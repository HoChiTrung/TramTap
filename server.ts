/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { Pool } from 'pg';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { Type } from '@google/genai';
import {
  calculateCalorieGoalBreakdown,
  detectAnomalies,
} from './src/utils/healthCalculations.js';
import {
  AI_MODEL_CHAIN,
  AIServiceError,
  classifyGeminiError,
  computePromptHash,
  FALLBACK_AI_MODEL,
  generateJsonWithFallback,
  generateStreamWithFallback,
  getGeminiApiKey,
  PRIMARY_AI_MODEL,
} from './lib/aiService.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

const getErrMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

app.use(express.json({ limit: '5mb' }));

// Enable CORS
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Authorization, x-auth-username'
  );
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Helper to strip empty/null keys from JSONB objects so DB storage stays minimal
function compactJson<T extends Record<string, any>>(obj: T | undefined | null): Record<string, any> {
  if (!obj || typeof obj !== 'object') return {};
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== '') {
      out[k] = v;
    }
  }
  return out;
}

// Aiven PostgreSQL Database Connection (via Vercel / local environment variables)
function resolveDatabaseConfig(): {
  rawUri: string;
  sourceKey: string | null;
  hasPlaceholder: boolean;
} {
  const candidates: Array<{ key: string; value: string | undefined }> = [
    { key: 'DATABASE_URL', value: process.env.DATABASE_URL },
    { key: 'POSTGRES_URL', value: process.env.POSTGRES_URL },
    { key: 'POSTGRES_URL_NON_POOLING', value: process.env.POSTGRES_URL_NON_POOLING },
    { key: 'POSTGRES_PRISMA_URL', value: process.env.POSTGRES_PRISMA_URL },
    { key: 'AIVEN_DATABASE_URL', value: process.env.AIVEN_DATABASE_URL },
    { key: 'AIVEN_POSTGRES_URL', value: process.env.AIVEN_POSTGRES_URL },
    { key: 'DATABASE_URI', value: process.env.DATABASE_URI },
    { key: 'POSTGRES_URI', value: process.env.POSTGRES_URI },
  ];

  let foundPlaceholder = false;
  for (const candidate of candidates) {
    // Strip accidental whitespace, newlines, or surrounding quotes copied from .env.example
    const cleaned = candidate.value?.trim().replace(/^["']+|["']+$/g, '').trim();
    if (!cleaned) continue;
    if (cleaned.includes('YOUR_AIVEN_PASSWORD') || cleaned.includes('[YOUR-PASSWORD]')) {
      foundPlaceholder = true;
      continue;
    }
    return { rawUri: cleaned, sourceKey: candidate.key, hasPlaceholder: false };
  }
  return { rawUri: '', sourceKey: null, hasPlaceholder: foundPlaceholder };
}

function stripSslModeParam(uri: string): string {
  if (!uri) return '';
  try {
    const parsed = new URL(uri);
    parsed.searchParams.delete('sslmode');
    parsed.searchParams.delete('pgbouncer');
    return parsed.toString();
  } catch {
    return uri
      .replace(/([?&])(sslmode|pgbouncer)=[^&]*&?/gi, '$1')
      .replace(/[?&]$/, '');
  }
}

const resolvedDbConfig = resolveDatabaseConfig();
const rawConnectionString = resolvedDbConfig.rawUri;
const cleanConnectionString = stripSslModeParam(rawConnectionString);

function parseDbInfo(uri: string): { host: string; databaseName: string; provider: string } {
  if (!uri) {
    return { host: 'Chưa cấu hình DATABASE_URL', databaseName: 'postgres', provider: 'PostgreSQL' };
  }
  try {
    const parsed = new URL(uri);
    const host = parsed.hostname || 'localhost';
    const provider = host.includes('supabase')
      ? 'Supabase'
      : host.includes('aiven')
        ? 'Aiven Cloud'
        : 'PostgreSQL';
    return {
      host,
      databaseName: parsed.pathname?.replace(/^\//, '') || 'postgres',
      provider,
    };
  } catch {
    return { host: 'PostgreSQL', databaseName: 'postgres', provider: 'PostgreSQL' };
  }
}

const dbInfo = parseDbInfo(rawConnectionString);
const isServerless = Boolean(process.env.VERCEL);

const pool = new Pool({
  connectionString: cleanConnectionString || undefined,
  ssl: cleanConnectionString
    ? {
        rejectUnauthorized: false,
      }
    : undefined,
  max: isServerless ? 1 : 3,
  idleTimeoutMillis: isServerless ? 3000 : 5000,
  connectionTimeoutMillis: 10000,
  allowExitOnIdle: isServerless,
});

pool.on('error', (err) => {
  console.warn('⚠️ Unexpected PostgreSQL pool error:', err.message);
  dbInitialized = false;
});

let dbInitialized = false;
let initPromise: Promise<boolean> | null = null;
let lastDbError: string | null = null;

const DB_CONNECTION_ERROR_MSG =
  'Không thể kết nối đến Cơ sở dữ liệu PostgreSQL. Hệ thống KHÔNG lưu vào bộ nhớ tạm để tránh mất dữ liệu. Vui lòng kiểm tra lại biến môi trường DATABASE_URL!';

function formatDbErrorMessage(detail?: string | null): string {
  const cleanDetail = detail?.trim();
  if (!cleanDetail) return DB_CONNECTION_ERROR_MSG;
  if (cleanDetail.startsWith(DB_CONNECTION_ERROR_MSG)) return cleanDetail;
  return `${DB_CONNECTION_ERROR_MSG} (Chi tiết: ${cleanDetail})`;
}

// Initialize Database Tables in PostgreSQL (Strictly Database-only, no temporary local fallback)
async function initDatabase(): Promise<boolean> {
  if (!cleanConnectionString) {
    dbInitialized = false;
    lastDbError = resolvedDbConfig.hasPlaceholder
      ? 'Biến môi trường DATABASE_URL đang dùng mật khẩu mẫu. Vui lòng thay bằng mật khẩu thật rồi khởi động lại / Redeploy!'
      : 'Thiếu biến môi trường DATABASE_URL trên máy chủ (Vercel -> Settings -> Environment Variables -> chọn Production & Preview rồi Redeploy).';
    console.error('❌', lastDbError);
    return false;
  }

  let client;
  try {
    client = await pool.connect();
    await client.query(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key VARCHAR(64) PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(64) PRIMARY KEY,
        username VARCHAR(50) UNIQUE NOT NULL,
        password VARCHAR(100) NOT NULL,
        full_name VARCHAR(100) NOT NULL,
        role VARCHAR(20) NOT NULL,
        phone VARCHAR(20),
        student_id VARCHAR(64),
        trainer_id VARCHAR(64),
        avatar_url TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS students (
        id VARCHAR(64) PRIMARY KEY,
        full_name VARCHAR(100) NOT NULL,
        gender VARCHAR(10) NOT NULL,
        age INT NOT NULL,
        height DECIMAL(4,2) NOT NULL,
        phone VARCHAR(20) NOT NULL,
        address VARCHAR(255),
        date_of_birth DATE NOT NULL,
        health_goal TEXT NOT NULL,
        target_metrics JSONB DEFAULT '{}'::jsonb,
        avatar_url TEXT,
        trainer_id VARCHAR(64),
        trainer_name VARCHAR(100),
        join_date DATE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS health_metrics (
        id VARCHAR(64) PRIMARY KEY,
        student_id VARCHAR(64) REFERENCES students(id) ON DELETE CASCADE,
        date DATE NOT NULL,
        timestamp BIGINT NOT NULL,
        weight DECIMAL(5,2) NOT NULL,
        subcutaneous_fat DECIMAL(4,1) NOT NULL,
        bone_calcium DECIMAL(3,1) NOT NULL,
        body_water DECIMAL(4,1) NOT NULL,
        muscle_mass DECIMAL(5,2) NOT NULL,
        body_type VARCHAR(50) NOT NULL,
        bmr INT NOT NULL,
        biological_age INT NOT NULL,
        visceral_fat DECIMAL(4,1) NOT NULL,
        abdomen DECIMAL(5,1),
        waist DECIMAL(5,1) NOT NULL,
        thigh DECIMAL(5,1),
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS ai_advices (
        id VARCHAR(64) PRIMARY KEY,
        student_id VARCHAR(64) REFERENCES students(id) ON DELETE CASCADE,
        metric_record_id VARCHAR(64),
        date DATE NOT NULL,
        status VARCHAR(30) NOT NULL,
        ai_draft_content JSONB NOT NULL,
        trainer_edited_content TEXT,
        trainer_note TEXT,
        approved_at VARCHAR(50),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS meal_logs (
        id VARCHAR(64) PRIMARY KEY,
        student_id VARCHAR(64) REFERENCES students(id) ON DELETE CASCADE,
        date DATE NOT NULL,
        meal_type VARCHAR(50) NOT NULL,
        image_url TEXT,
        food_description TEXT,
        estimated_calories INT DEFAULT 0,
        macros JSONB DEFAULT '{}'::jsonb,
        trainer_reaction VARCHAR(10),
        trainer_comment TEXT,
        logged_at VARCHAR(20),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS workout_logs (
        id VARCHAR(64) PRIMARY KEY,
        student_id VARCHAR(64) REFERENCES students(id) ON DELETE CASCADE,
        date DATE NOT NULL,
        plan_title VARCHAR(255) NOT NULL,
        duration_minutes INT DEFAULT 45,
        exercises JSONB DEFAULT '[]'::jsonb,
        trainer_reaction VARCHAR(10),
        trainer_comment TEXT,
        logged_at VARCHAR(20),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS physique_photos (
        id VARCHAR(64) PRIMARY KEY,
        student_id VARCHAR(64) REFERENCES students(id) ON DELETE CASCADE,
        date DATE NOT NULL,
        image_url TEXT NOT NULL,
        photo_type VARCHAR(20) NOT NULL,
        weight DECIMAL(5,2),
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS badges (
        id VARCHAR(64) PRIMARY KEY,
        student_id VARCHAR(64) REFERENCES students(id) ON DELETE CASCADE,
        title VARCHAR(100) NOT NULL,
        description TEXT NOT NULL,
        icon VARCHAR(20) NOT NULL,
        unlocked_at VARCHAR(50),
        category VARCHAR(30) NOT NULL
      );

      CREATE TABLE IF NOT EXISTS smart_notifications (
        id VARCHAR(64) PRIMARY KEY,
        use_case_id VARCHAR(30) NOT NULL,
        student_id VARCHAR(64) REFERENCES students(id) ON DELETE CASCADE,
        title VARCHAR(255) NOT NULL,
        message TEXT NOT NULL,
        priority VARCHAR(20) NOT NULL,
        created_at VARCHAR(50) NOT NULL,
        read BOOLEAN DEFAULT FALSE
      );
    `);

    // Ensure multi-trainer, ownership, AI metadata & Herbalife discount tier columns exist
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(20);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS trainer_id VARCHAR(64);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS discount_tier INT DEFAULT 50;
      ALTER TABLE students ADD COLUMN IF NOT EXISTS trainer_id VARCHAR(64);
      ALTER TABLE students ADD COLUMN IF NOT EXISTS trainer_name VARCHAR(100);
      ALTER TABLE students ADD COLUMN IF NOT EXISTS join_date DATE;
      ALTER TABLE health_metrics ALTER COLUMN visceral_fat TYPE DECIMAL(4,1);
      ALTER TABLE health_metrics ADD COLUMN IF NOT EXISTS abdomen DECIMAL(5,1);
      ALTER TABLE health_metrics ADD COLUMN IF NOT EXISTS thigh DECIMAL(5,1);
      ALTER TABLE ai_advices ADD COLUMN IF NOT EXISTS source VARCHAR(30) DEFAULT 'fallback-rule';
      ALTER TABLE ai_advices ADD COLUMN IF NOT EXISTS model_name VARCHAR(80);
      ALTER TABLE ai_advices ADD COLUMN IF NOT EXISTS prompt_hash VARCHAR(64);
      ALTER TABLE ai_advices ADD COLUMN IF NOT EXISTS error_note TEXT;

      CREATE TABLE IF NOT EXISTS ai_chat_messages (
        id VARCHAR(64) PRIMARY KEY,
        student_id VARCHAR(64) REFERENCES students(id) ON DELETE CASCADE,
        sender_role VARCHAR(20) NOT NULL,
        author_role VARCHAR(20) NOT NULL DEFAULT 'trainer',
        content TEXT NOT NULL,
        model_name VARCHAR(80),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ai_chat_student_created
        ON ai_chat_messages (student_id, created_at);

      CREATE TABLE IF NOT EXISTS ai_plans (
        id VARCHAR(64) PRIMARY KEY,
        student_id VARCHAR(64) REFERENCES students(id) ON DELETE CASCADE,
        focus_type VARCHAR(40) NOT NULL,
        calorie_target INT NOT NULL,
        plan_content JSONB NOT NULL,
        model_name VARCHAR(80),
        created_by_role VARCHAR(20) DEFAULT 'trainer',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ai_plans_student_created
        ON ai_plans (student_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS ai_usage_logs (
        id SERIAL PRIMARY KEY,
        actor_key VARCHAR(120) NOT NULL,
        endpoint VARCHAR(60) NOT NULL,
        model_name VARCHAR(80),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ai_usage_actor_time
        ON ai_usage_logs (actor_key, created_at DESC);
    `);

    // Ensure default admin account (tk: admin, mk: 123) exists in PostgreSQL DB
    await client.query(
      `INSERT INTO users (id, username, password, full_name, role, phone, student_id, trainer_id, avatar_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (username) DO UPDATE SET role = 'admin'`,
      [
        'user-admin-1',
        'admin',
        '123',
        'Quản Trị Viên (Admin)',
        'admin',
        '',
        null,
        null,
        '',
      ]
    );

    // Ensure default trainer account exists in PostgreSQL DB
    await client.query(
      `INSERT INTO users (id, username, password, full_name, role, phone, student_id, trainer_id, avatar_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (username) DO NOTHING`,
      [
        'user-trainer-1',
        'trunghbl',
        '123',
        'Huấn Luyện Viên Trung HBL',
        'trainer',
        '',
        null,
        null,
        '',
      ]
    );

    // Tuition, Debt, Herbalife Product Catalog, Revenue Allocation & Operating Cost Tables
    await client.query(`
      CREATE TABLE IF NOT EXISTS revenue_entities (
        id VARCHAR(64) PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        is_active BOOLEAN DEFAULT TRUE,
        sort_order INT DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS herbalife_products (
        id VARCHAR(64) PRIMARY KEY,
        name VARCHAR(160) NOT NULL,
        unit_label VARCHAR(40) NOT NULL DEFAULT 'hộp',
        portion_unit_label VARCHAR(40) NOT NULL DEFAULT 'hộp',
        portions_per_unit DECIMAL(6,2) NOT NULL DEFAULT 1,
        prices JSONB NOT NULL DEFAULT '{}'::jsonb,
        is_active BOOLEAN DEFAULT TRUE,
        sort_order INT DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS tuition_packages (
        id VARCHAR(64) PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        monthly_price BIGINT NOT NULL DEFAULT 0,
        default_duration_months DECIMAL(5,2) NOT NULL DEFAULT 1,
        default_splits JSONB DEFAULT '{}'::jsonb,
        bom_items JSONB DEFAULT '[]'::jsonb,
        is_active BOOLEAN DEFAULT TRUE,
        sort_order INT DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      ALTER TABLE tuition_packages ADD COLUMN IF NOT EXISTS bom_items JSONB DEFAULT '[]'::jsonb;

      CREATE TABLE IF NOT EXISTS tuition_contracts (
        id VARCHAR(64) PRIMARY KEY,
        student_code VARCHAR(40) NOT NULL,
        student_id VARCHAR(64),
        student_name VARCHAR(180) NOT NULL,
        phone VARCHAR(30) DEFAULT '',
        referrer_name VARCHAR(120) DEFAULT '',
        trainer_id VARCHAR(64),
        trainer_name VARCHAR(120) DEFAULT '',
        package_id VARCHAR(64),
        package_name VARCHAR(120) NOT NULL,
        start_date DATE NOT NULL,
        unit_price BIGINT NOT NULL DEFAULT 0,
        duration_months DECIMAL(5,2) NOT NULL DEFAULT 1,
        total_amount BIGINT NOT NULL DEFAULT 0,
        discount_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
        discounted_price BIGINT NOT NULL DEFAULT 0,
        trainer_discount_tier INT NOT NULL DEFAULT 50,
        referrer_discount_tier INT NOT NULL DEFAULT 50,
        trainer_product_cost BIGINT NOT NULL DEFAULT 0,
        referrer_product_cost BIGINT NOT NULL DEFAULT 0,
        paid_amount BIGINT NOT NULL DEFAULT 0,
        allocations JSONB DEFAULT '{}'::jsonb,
        is_manual_allocation BOOLEAN DEFAULT FALSE,
        allocation_basis VARCHAR(20) DEFAULT 'margin',
        notes TEXT DEFAULT '',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      ALTER TABLE tuition_contracts ADD COLUMN IF NOT EXISTS discount_percent DECIMAL(5,2) NOT NULL DEFAULT 0;
      ALTER TABLE tuition_contracts ADD COLUMN IF NOT EXISTS discounted_price BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE tuition_contracts ADD COLUMN IF NOT EXISTS trainer_discount_tier INT NOT NULL DEFAULT 50;
      ALTER TABLE tuition_contracts ADD COLUMN IF NOT EXISTS referrer_discount_tier INT NOT NULL DEFAULT 50;
      ALTER TABLE tuition_contracts ADD COLUMN IF NOT EXISTS trainer_product_cost BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE tuition_contracts ADD COLUMN IF NOT EXISTS referrer_product_cost BIGINT NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS operating_costs (
        id VARCHAR(64) PRIMARY KEY,
        cost_date DATE NOT NULL,
        category VARCHAR(80) NOT NULL,
        title VARCHAR(200) NOT NULL,
        amount BIGINT NOT NULL DEFAULT 0,
        notes TEXT DEFAULT '',
        created_by VARCHAR(64),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    // Seed official Herbalife Vietnam Price List (Effective 08/08/2026, VAT included)
    const prodCountRes = await client.query('SELECT COUNT(*)::int AS cnt FROM herbalife_products');
    if ((prodCountRes.rows[0]?.cnt || 0) === 0) {
      const officialProducts = [
        {
          id: 'prod-f1',
          name: 'Hỗn Hợp Dinh Dưỡng Công Thức 1 (F1 - 550g)',
          unitLabel: 'hộp',
          portionUnitLabel: 'khẩu phần',
          portionsPerUnit: 22,
          prices: { '0': 1178280, '25': 922663, '35': 820418, '42': 748845, '50': 667048 },
          sortOrder: 1,
        },
        {
          id: 'prod-tea',
          name: 'Trà Thảo Mộc Cô Đặc (51g)',
          unitLabel: 'hũ',
          portionUnitLabel: 'hũ',
          portionsPerUnit: 1,
          prices: { '0': 860760, '25': 670178, '35': 593945, '42': 540582, '50': 479596 },
          sortOrder: 2,
        },
        {
          id: 'prod-rebuild',
          name: 'Herbalife 24 Rebuild Strength - Sô Cô La (1,010kg)',
          unitLabel: 'hũ',
          portionUnitLabel: 'hũ',
          portionsPerUnit: 1,
          prices: { '0': 2430000, '25': 1892402, '35': 1677363, '42': 1526835, '50': 1354804 },
          sortOrder: 3,
        },
        {
          id: 'prod-ppp',
          name: 'Bột Protein (240g)',
          unitLabel: 'hộp',
          portionUnitLabel: 'hộp',
          portionsPerUnit: 1,
          prices: { '0': 913680, '25': 711547, '35': 630694, '42': 574097, '50': 509414 },
          sortOrder: 4,
        },
        {
          id: 'prod-aloe',
          name: 'Lô Hội Thảo Mộc Cô Đặc (473ml)',
          unitLabel: 'chai',
          portionUnitLabel: 'chai',
          portionsPerUnit: 1,
          prices: { '0': 1156680, '25': 900813, '35': 798466, '42': 726823, '50': 644945 },
          sortOrder: 5,
        },
        {
          id: 'prod-fiber',
          name: 'Hỗn Hợp Chất Xơ Hoạt Hóa - Hương Táo (210g)',
          unitLabel: 'hộp',
          portionUnitLabel: 'hộp',
          portionsPerUnit: 1,
          prices: { '0': 1092960, '25': 851154, '35': 754432, '42': 686726, '50': 609348 },
          sortOrder: 6,
        },
      ];
      for (const p of officialProducts) {
        await client.query(
          `INSERT INTO herbalife_products (id, name, unit_label, portion_unit_label, portions_per_unit, prices, is_active, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, TRUE, $7)
           ON CONFLICT (id) DO NOTHING`,
          [
            p.id,
            p.name,
            p.unitLabel,
            p.portionUnitLabel,
            p.portionsPerUnit,
            JSON.stringify(p.prices),
            p.sortOrder,
          ]
        );
      }
    }

    // Seed default revenue entities only when catalog is empty
    const entityCountRes = await client.query('SELECT COUNT(*)::int AS cnt FROM revenue_entities');
    if ((entityCountRes.rows[0]?.cnt || 0) === 0) {
      const defaultEntities = [
        { id: 'ent-trung', name: 'HT-Trung', sortOrder: 1 },
        { id: 'ent-giac', name: 'HT-Giác', sortOrder: 2 },
        { id: 'ent-khac', name: 'HT-Khác', sortOrder: 3 },
      ];
      for (const ent of defaultEntities) {
        await client.query(
          `INSERT INTO revenue_entities (id, name, is_active, sort_order)
           VALUES ($1, $2, TRUE, $3)
           ON CONFLICT (id) DO NOTHING`,
          [ent.id, ent.name, ent.sortOrder]
        );
      }
    }

    const standardPackages = [
      {
        id: 'pkg-tap-luyen',
        name: 'Gói tập luyện',
        monthlyPrice: 300000,
        defaultDurationMonths: 1,
        defaultSplits: { trainer: 100, referrer: 0 },
        bomItems: [],
        sortOrder: 1,
      },
      {
        id: 'pkg-1tr5',
        name: 'Gói 1tr5',
        monthlyPrice: 1500000,
        defaultDurationMonths: 1,
        defaultSplits: { trainer: 50, referrer: 50 },
        bomItems: [{ productId: 'prod-f1', quantity: 30, buyerRole: 'trainer' }],
        sortOrder: 2,
      },
      {
        id: 'pkg-co-ban',
        name: 'Gói 2tr5 (Cơ bản)',
        monthlyPrice: 2500000,
        defaultDurationMonths: 1,
        defaultSplits: { trainer: 50, referrer: 50 },
        bomItems: [
          { productId: 'prod-f1', quantity: 30, buyerRole: 'trainer' },
          { productId: 'prod-tea', quantity: 1, buyerRole: 'trainer' },
        ],
        sortOrder: 3,
      },
      {
        id: 'pkg-nang-cao',
        name: 'Gói 3tr7 (Nâng cao)',
        monthlyPrice: 3700000,
        defaultDurationMonths: 1,
        defaultSplits: { trainer: 50, referrer: 50 },
        bomItems: [
          { productId: 'prod-f1', quantity: 30, buyerRole: 'trainer' },
          { productId: 'prod-tea', quantity: 1, buyerRole: 'trainer' },
          { productId: 'prod-f1', quantity: 30, buyerRole: 'referrer' },
        ],
        sortOrder: 4,
      },
      {
        id: 'pkg-toi-uu',
        name: 'Gói 5tr5 (Tối ưu)',
        monthlyPrice: 5500000,
        defaultDurationMonths: 1,
        defaultSplits: { trainer: 50, referrer: 50 },
        bomItems: [
          { productId: 'prod-f1', quantity: 30, buyerRole: 'trainer' },
          { productId: 'prod-tea', quantity: 1, buyerRole: 'trainer' },
          { productId: 'prod-f1', quantity: 30, buyerRole: 'referrer' },
          { productId: 'prod-rebuild', quantity: 1, buyerRole: 'referrer' },
        ],
        sortOrder: 5,
      },
    ];

    // Seed default tuition packages only when catalog is empty
    const pkgCountRes = await client.query('SELECT COUNT(*)::int AS cnt FROM tuition_packages');
    if ((pkgCountRes.rows[0]?.cnt || 0) === 0) {
      for (const pkg of standardPackages) {
        await client.query(
          `INSERT INTO tuition_packages (id, name, monthly_price, default_duration_months, default_splits, bom_items, is_active, sort_order)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, TRUE, $7)
           ON CONFLICT (id) DO NOTHING`,
          [
            pkg.id,
            pkg.name,
            pkg.monthlyPrice,
            pkg.defaultDurationMonths,
            JSON.stringify(pkg.defaultSplits),
            JSON.stringify(pkg.bomItems),
            pkg.sortOrder,
          ]
        );
      }
    }

    // One-time idempotent migration to apply Herbalife BOMs, 2tr5 pricing, and 50/50 profit splits (>= 1tr5)
    const bomMigFlag = await client.query(
      `SELECT value FROM system_settings WHERE key = 'seed_herbalife_bom_v1'`
    );
    if (bomMigFlag.rows.length === 0) {
      for (const pkg of standardPackages) {
        const existsRes = await client.query('SELECT id FROM tuition_packages WHERE id = $1', [pkg.id]);
        if (existsRes.rows.length > 0) {
          await client.query(
            `UPDATE tuition_packages
             SET name = $1, monthly_price = $2, default_splits = $3::jsonb, bom_items = $4::jsonb, sort_order = $5
             WHERE id = $6`,
            [
              pkg.name,
              pkg.monthlyPrice,
              JSON.stringify(pkg.defaultSplits),
              JSON.stringify(pkg.bomItems),
              pkg.sortOrder,
              pkg.id,
            ]
          );
        } else {
          await client.query(
            `INSERT INTO tuition_packages (id, name, monthly_price, default_duration_months, default_splits, bom_items, is_active, sort_order)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, TRUE, $7)
             ON CONFLICT (id) DO NOTHING`,
            [
              pkg.id,
              pkg.name,
              pkg.monthlyPrice,
              pkg.defaultDurationMonths,
              JSON.stringify(pkg.defaultSplits),
              JSON.stringify(pkg.bomItems),
              pkg.sortOrder,
            ]
          );
        }
      }
      await client.query(
        `INSERT INTO system_settings (key, value) VALUES ('seed_herbalife_bom_v1', 'done')
         ON CONFLICT (key) DO UPDATE SET value = 'done', updated_at = NOW()`
      );
    }

    dbInitialized = true;
    lastDbError = null;
    console.log(`✅ Connected to ${dbInfo.provider} PostgreSQL database: ${dbInfo.databaseName} (${dbInfo.host})`);
    return true;
  } catch (err) {
    dbInitialized = false;
    lastDbError = getErrMessage(err);
    console.error('❌ PostgreSQL connection failed:', lastDbError);
    return false;
  } finally {
    if (client) client.release();
  }
}

async function ensureDbReady(): Promise<void> {
  if (dbInitialized) return;
  if (!initPromise) {
    initPromise = initDatabase().finally(() => {
      initPromise = null;
    });
  }
  const ok = await initPromise;
  if (!ok) {
    throw new Error(formatDbErrorMessage(lastDbError));
  }
}

function handleDbRouteError(res: express.Response, err: unknown) {
  const msg = getErrMessage(err);
  const isConnErr =
    !dbInitialized ||
    /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|timeout|terminated|Connection|SSL|connect/i.test(msg);
  if (isConnErr) {
    dbInitialized = false;
    if (!msg.startsWith(DB_CONNECTION_ERROR_MSG)) {
      lastDbError = msg;
    }
    return res.status(503).json({
      error: formatDbErrorMessage(msg),
      dbDisconnected: true,
    });
  }
  return res.status(500).json({ error: msg });
}

// Health Check API (Verifies live connection to PostgreSQL)
app.get('/api/health', async (req, res) => {
  const runtimeInfo = {
    backendRunning: true,
    runtime: isServerless ? 'vercel-serverless' : 'node-server',
    vercelEnv: process.env.VERCEL_ENV || null,
    envConfigured: Boolean(cleanConnectionString),
    envKey: resolvedDbConfig.sourceKey,
  };

  try {
    await ensureDbReady();
    await pool.query('SELECT 1');
    return res.json({
      status: 'ok',
      ...runtimeInfo,
      databaseConnected: true,
      dbType: `PostgreSQL (${dbInfo.provider})`,
      databaseName: dbInfo.databaseName,
      host: dbInfo.host,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    dbInitialized = false;
    const errMsg = getErrMessage(err);
    if (!errMsg.startsWith(DB_CONNECTION_ERROR_MSG)) {
      lastDbError = errMsg;
    }
    return res.status(503).json({
      status: 'error',
      ...runtimeInfo,
      databaseConnected: false,
      dbType: `PostgreSQL (${dbInfo.provider} - Disconnected)`,
      databaseName: dbInfo.databaseName,
      host: dbInfo.host,
      error: formatDbErrorMessage(errMsg),
      timestamp: new Date().toISOString(),
    });
  }
});

// Auth API: Login (Strictly from PostgreSQL Database)
app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Vui lòng nhập tên đăng nhập và mật khẩu!' });
    }

    await ensureDbReady();

    const cleanUsername = String(username).trim().toLowerCase();
    const cleanPassword = String(password).trim();

    const result = await pool.query(
      'SELECT id, username, full_name, role, phone, student_id, trainer_id, avatar_url, discount_tier FROM users WHERE LOWER(username) = $1 AND password = $2',
      [cleanUsername, cleanPassword]
    );

    if (result.rows.length > 0) {
      const u = result.rows[0];
      return res.json({
        success: true,
        user: {
          id: u.id,
          username: u.username,
          fullName: u.full_name,
          role: u.role,
          phone: u.phone || '',
          studentId: u.student_id,
          trainerId: u.trainer_id,
          avatarUrl: u.avatar_url || '',
          discountTier: Number.isFinite(Number(u.discount_tier)) ? Number(u.discount_tier) : 50,
        },
      });
    }

    return res.status(401).json({ error: 'Tên đăng nhập hoặc mật khẩu không chính xác!' });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Row mappers shared between individual GET endpoints and /api/bootstrap
function mapUserRow(r: any) {
  return {
    id: r.id,
    username: r.username,
    password: r.password,
    fullName: r.full_name,
    role: r.role as 'admin' | 'trainer' | 'student',
    phone: r.phone || '',
    studentId: r.student_id || null,
    trainerId: r.trainer_id || null,
    discountTier: Number.isFinite(Number(r.discount_tier)) ? Number(r.discount_tier) : 50,
    createdAt: r.created_at ? new Date(r.created_at).toISOString().split('T')[0] : '',
  };
}

function mapStudentRow(r: any) {
  return {
    id: r.id,
    fullName: r.full_name,
    gender: r.gender,
    age: r.age,
    height: parseFloat(r.height),
    phone: r.phone,
    address: r.address || '',
    dateOfBirth: r.date_of_birth ? new Date(r.date_of_birth).toISOString().split('T')[0] : '',
    healthGoal: r.health_goal,
    targetMetrics: r.target_metrics || {},
    avatarUrl: r.avatar_url || '',
    trainerId: r.trainer_id || '',
    trainerName: r.trainer_name || '',
    joinDate: (r.resolved_join_date || r.join_date)
      ? new Date(r.resolved_join_date || r.join_date).toISOString().split('T')[0]
      : '',
    createdAt: r.created_at ? new Date(r.created_at).toISOString().split('T')[0] : '',
  };
}

function mapMetricRow(r: any) {
  return {
    id: r.id,
    studentId: r.student_id,
    date: r.date ? new Date(r.date).toISOString().split('T')[0] : '',
    timestamp: Number(r.timestamp),
    weight: parseFloat(r.weight),
    subcutaneousFat: parseFloat(r.subcutaneous_fat),
    boneCalcium: parseFloat(r.bone_calcium),
    bodyWater: parseFloat(r.body_water),
    muscleMass: parseFloat(r.muscle_mass),
    bodyType: r.body_type,
    bmr: parseInt(r.bmr, 10),
    biologicalAge: parseInt(r.biological_age, 10),
    visceralFat: parseFloat(r.visceral_fat),
    abdomen: r.abdomen !== null && r.abdomen !== undefined ? parseFloat(r.abdomen) : undefined,
    waist: parseFloat(r.waist),
    thigh: r.thigh !== null && r.thigh !== undefined ? parseFloat(r.thigh) : undefined,
    notes: r.notes || '',
  };
}

function mapAdviceRow(r: any) {
  return {
    id: r.id,
    studentId: r.student_id,
    metricRecordId: r.metric_record_id,
    date: r.date ? new Date(r.date).toISOString().split('T')[0] : '',
    status: r.status,
    aiDraftContent: r.ai_draft_content,
    trainerEditedContent: r.trainer_edited_content,
    trainerNote: r.trainer_note,
    approvedAt: r.approved_at,
    source: r.source === 'gemini-ai' ? 'gemini-ai' : 'fallback-rule',
    modelName: r.model_name || undefined,
    promptHash: r.prompt_hash || undefined,
    errorNote: r.error_note || undefined,
  };
}

function mapMealRow(r: any) {
  return {
    id: r.id,
    studentId: r.student_id,
    date: r.date ? new Date(r.date).toISOString().split('T')[0] : '',
    mealType: r.meal_type,
    imageUrl: r.image_url || '',
    foodDescription: r.food_description || '',
    estimatedCalories: r.estimated_calories || 0,
    macros: r.macros || { protein: 0, carbs: 0, fat: 0 },
    trainerReaction: r.trainer_reaction,
    trainerComment: r.trainer_comment,
    loggedAt: r.logged_at,
  };
}

function mapWorkoutRow(r: any) {
  return {
    id: r.id,
    studentId: r.student_id,
    date: r.date ? new Date(r.date).toISOString().split('T')[0] : '',
    planTitle: r.plan_title,
    durationMinutes: r.duration_minutes,
    exercises: r.exercises || [],
    trainerReaction: r.trainer_reaction,
    trainerComment: r.trainer_comment,
    loggedAt: r.logged_at,
  };
}

function mapPhotoRow(r: any) {
  return {
    id: r.id,
    studentId: r.student_id,
    date: r.date ? new Date(r.date).toISOString().split('T')[0] : '',
    imageUrl: r.image_url,
    photoType: r.photo_type,
    weight: parseFloat(r.weight),
    notes: r.notes || '',
  };
}

function mapNotificationRow(r: any) {
  return {
    id: r.id,
    useCaseId: r.use_case_id,
    studentId: r.student_id,
    title: r.title,
    message: r.message,
    priority: r.priority,
    createdAt: r.created_at,
    read: r.read,
  };
}

// Single-request bootstrap API: runs all core queries in parallel to avoid cold-start fan-out
app.get('/api/bootstrap', async (req, res) => {
  try {
    await ensureDbReady();
    const [
      usersRes,
      studentsRes,
      metricsRes,
      advicesRes,
      mealsRes,
      workoutsRes,
      photosRes,
      notificationsRes,
    ] = await Promise.all([
      pool.query(
        'SELECT id, username, password, full_name, role, phone, student_id, trainer_id, discount_tier, created_at FROM users ORDER BY created_at DESC'
      ),
      pool.query(
        `SELECT s.*,
          COALESCE(
            s.join_date,
            (SELECT tc.start_date FROM tuition_contracts tc WHERE tc.student_id = s.id ORDER BY tc.start_date ASC LIMIT 1)
          ) AS resolved_join_date
         FROM students s
         ORDER BY s.created_at DESC`
      ),
      pool.query('SELECT * FROM health_metrics ORDER BY timestamp ASC'),
      pool.query('SELECT * FROM ai_advices ORDER BY date DESC'),
      pool.query('SELECT * FROM meal_logs ORDER BY date DESC, logged_at DESC'),
      pool.query('SELECT * FROM workout_logs ORDER BY date DESC'),
      pool.query('SELECT * FROM physique_photos ORDER BY date ASC'),
      pool.query('SELECT * FROM smart_notifications ORDER BY created_at DESC'),
    ]);

    return res.json({
      databaseConnected: true,
      databaseName: dbInfo.databaseName,
      host: dbInfo.host,
      users: usersRes.rows.map(mapUserRow),
      students: studentsRes.rows.map(mapStudentRow),
      metrics: metricsRes.rows.map(mapMetricRow),
      advices: advicesRes.rows.map(mapAdviceRow),
      meals: mealsRes.rows.map(mapMealRow),
      workouts: workoutsRes.rows.map(mapWorkoutRow),
      photos: photosRes.rows.map(mapPhotoRow),
      notifications: notificationsRes.rows.map(mapNotificationRow),
    });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Users & Trainers Management API (Strictly Stored in PostgreSQL Database)
app.get('/api/users', async (req, res) => {
  try {
    await ensureDbReady();
    const result = await pool.query(
      'SELECT id, username, password, full_name, role, phone, student_id, trainer_id, discount_tier, created_at FROM users ORDER BY created_at DESC'
    );
    return res.json(result.rows.map(mapUserRow));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.post('/api/users', async (req, res) => {
  try {
    await ensureDbReady();

    const { username, password, fullName, role, phone, studentId, trainerId, discountTier } = req.body;
    const cleanUsername = String(username || '').trim();
    const cleanPassword = String(password || '123').trim();
    const cleanName = String(fullName || '').trim();
    const validRole: 'admin' | 'trainer' | 'student' =
      role === 'admin' || role === 'trainer' || role === 'student' ? role : 'trainer';
    const rawTier = Number(discountTier);
    const validDiscountTier = [0, 25, 35, 42, 50].includes(rawTier) ? rawTier : 50;

    if (!cleanUsername || !cleanName) {
      return res
        .status(400)
        .json({ error: 'Vui lòng nhập đầy đủ Họ tên và Tên đăng nhập!' });
    }

    const existingCheck = await pool.query(
      'SELECT id FROM users WHERE LOWER(username) = LOWER($1)',
      [cleanUsername]
    );
    if (existingCheck.rows.length > 0) {
      return res
        .status(400)
        .json({ error: `Tên đăng nhập "${cleanUsername}" đã tồn tại trong Database!` });
    }

    const newUser = {
      id: `user-${validRole}-${Date.now()}`,
      username: cleanUsername,
      password: cleanPassword,
      fullName: cleanName,
      role: validRole,
      phone: String(phone || '').trim(),
      studentId: studentId || null,
      trainerId: trainerId || null,
      discountTier: validDiscountTier,
      avatarUrl: '',
      createdAt: new Date().toISOString().split('T')[0],
    };

    await pool.query(
      `INSERT INTO users (id, username, password, full_name, role, phone, student_id, trainer_id, discount_tier, avatar_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        newUser.id,
        newUser.username,
        newUser.password,
        newUser.fullName,
        newUser.role,
        newUser.phone,
        newUser.studentId,
        newUser.trainerId,
        newUser.discountTier,
        '',
      ]
    );

    return res.status(201).json(newUser);
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/users/:id', async (req, res) => {
  try {
    await ensureDbReady();

    const { id } = req.params;
    const { username, password, fullName, role, phone, trainerId, discountTier } = req.body;

    const existingRes = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản người dùng trong Database!' });
    }
    const existing = existingRes.rows[0];

    const nextUsername = username ? String(username).trim() : existing.username;
    const dupCheck = await pool.query(
      'SELECT id FROM users WHERE id <> $1 AND LOWER(username) = LOWER($2)',
      [id, nextUsername]
    );
    if (dupCheck.rows.length > 0) {
      return res
        .status(400)
        .json({ error: `Tên đăng nhập "${nextUsername}" đã được sử dụng trong Database!` });
    }

    const parsedTier = Number(discountTier);
    const nextDiscountTier =
      discountTier !== undefined && [0, 25, 35, 42, 50].includes(parsedTier)
        ? parsedTier
        : Number.isFinite(Number(existing.discount_tier))
        ? Number(existing.discount_tier)
        : 50;

    const updatedUser = {
      id,
      username: nextUsername,
      password: password ? String(password).trim() : existing.password,
      fullName: fullName ? String(fullName).trim() : existing.full_name,
      role:
        role === 'admin' || role === 'trainer' || role === 'student'
          ? role
          : existing.role,
      phone: phone !== undefined ? String(phone).trim() : existing.phone || '',
      studentId: existing.student_id || null,
      trainerId: trainerId !== undefined ? trainerId : existing.trainer_id || null,
      discountTier: nextDiscountTier,
      createdAt: existing.created_at
        ? new Date(existing.created_at).toISOString().split('T')[0]
        : '',
    };

    await pool.query(
      `UPDATE users SET username = $1, password = $2, full_name = $3, role = $4, phone = $5, trainer_id = $6, discount_tier = $7 WHERE id = $8`,
      [
        updatedUser.username,
        updatedUser.password,
        updatedUser.fullName,
        updatedUser.role,
        updatedUser.phone || '',
        updatedUser.trainerId || null,
        updatedUser.discountTier,
        id,
      ]
    );

    if (updatedUser.role === 'trainer' && fullName) {
      await pool.query(
        `UPDATE students SET trainer_name = $1 WHERE trainer_id = $2`,
        [updatedUser.fullName, id]
      );
    }

    return res.json(updatedUser);
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/users/:id', async (req, res) => {
  try {
    await ensureDbReady();

    const { id } = req.params;
    const targetRes = await pool.query('SELECT username FROM users WHERE id = $1', [id]);
    if (targetRes.rows.length === 0) {
      return res.status(404).json({ error: 'Tài khoản không tồn tại trong Database!' });
    }
    if (String(targetRes.rows[0].username).toLowerCase() === 'admin') {
      return res.status(400).json({ error: 'Không thể xóa tài khoản Admin gốc của hệ thống!' });
    }

    await pool.query('DELETE FROM users WHERE id = $1', [id]);
    return res.json({ success: true });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Students API (Strictly Stored in PostgreSQL Database)
app.get('/api/students', async (req, res) => {
  try {
    await ensureDbReady();
    const result = await pool.query(
      `SELECT s.*,
        COALESCE(
          s.join_date,
          (SELECT tc.start_date FROM tuition_contracts tc WHERE tc.student_id = s.id ORDER BY tc.start_date ASC LIMIT 1)
        ) AS resolved_join_date
       FROM students s
       ORDER BY s.created_at DESC`
    );
    return res.json(result.rows.map(mapStudentRow));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.post('/api/students', async (req, res) => {
  try {
    await ensureDbReady();

    const s = req.body;
    const studentId = s.id || `student-${Date.now()}`;
    const shouldCreateAccount = s.createAccount !== false;
    const initialUsername = String(s.initialUsername || s.phone || studentId).trim();
    const initialPassword = String(s.initialPassword || '123').trim();
    const ageNum = Number(s.age) || 25;
    const safeDob =
      s.dateOfBirth && String(s.dateOfBirth).trim()
        ? s.dateOfBirth
        : `${new Date().getFullYear() - ageNum}-01-01`;
    const safeGoal =
      s.healthGoal && String(s.healthGoal).trim()
        ? s.healthGoal.trim()
        : shouldCreateAccount
        ? 'Cân đối vóc dáng & Cải thiện sức khỏe'
        : 'Tập luyện nâng cao sức khỏe';

    // Check if username already exists for another user in PostgreSQL (only when creating account)
    if (shouldCreateAccount) {
      const dupUser = await pool.query(
        'SELECT id, student_id FROM users WHERE LOWER(username) = LOWER($1)',
        [initialUsername]
      );
      if (dupUser.rows.length > 0 && dupUser.rows[0].student_id !== studentId) {
        return res.status(400).json({
          error: `Tên đăng nhập "${initialUsername}" đã tồn tại trong Database! Vui lòng chọn tên đăng nhập khác.`,
        });
      }
    }

    // Resolve trainer ownership from PostgreSQL users table
    let resolvedTrainerId = s.trainerId ? String(s.trainerId).trim() : '';
    let resolvedTrainerName = s.trainerName ? String(s.trainerName).trim() : '';

    if (resolvedTrainerId && !resolvedTrainerName) {
      const trRes = await pool.query('SELECT full_name FROM users WHERE id = $1', [
        resolvedTrainerId,
      ]);
      if (trRes.rows.length > 0) {
        resolvedTrainerName = trRes.rows[0].full_name;
      }
    } else if (!resolvedTrainerId && req.headers['x-auth-username']) {
      const trRes = await pool.query(
        'SELECT id, full_name FROM users WHERE LOWER(username) = LOWER($1)',
        [String(req.headers['x-auth-username'])]
      );
      if (trRes.rows.length > 0) {
        resolvedTrainerId = trRes.rows[0].id;
        resolvedTrainerName = trRes.rows[0].full_name;
      }
    }

    const safeJoinDate =
      s.joinDate && String(s.joinDate).trim()
        ? String(s.joinDate).trim()
        : new Date().toISOString().split('T')[0];

    const newStudentRecord = {
      id: studentId,
      fullName: String(s.fullName || '').trim(),
      gender: s.gender || 'Nam',
      age: ageNum,
      height: Number(s.height) || 1.7,
      phone: String(s.phone || '').trim().slice(0, 20),
      address: String(s.address || '').trim().slice(0, 255),
      dateOfBirth: safeDob,
      healthGoal: safeGoal,
      targetMetrics: compactJson(s.targetMetrics),
      avatarUrl: s.avatarUrl || '',
      trainerId: resolvedTrainerId,
      trainerName: resolvedTrainerName,
      joinDate: safeJoinDate,
      createdAt: s.createdAt || new Date().toISOString().split('T')[0],
    };

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO students (id, full_name, gender, age, height, phone, address, date_of_birth, health_goal, target_metrics, avatar_url, trainer_id, trainer_name, join_date, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (id) DO UPDATE SET
           full_name = EXCLUDED.full_name,
           gender = EXCLUDED.gender,
           age = EXCLUDED.age,
           height = EXCLUDED.height,
           phone = EXCLUDED.phone,
           address = EXCLUDED.address,
           date_of_birth = EXCLUDED.date_of_birth,
           health_goal = EXCLUDED.health_goal,
           target_metrics = EXCLUDED.target_metrics,
           avatar_url = EXCLUDED.avatar_url,
           trainer_id = EXCLUDED.trainer_id,
           trainer_name = EXCLUDED.trainer_name,
           join_date = EXCLUDED.join_date`,
        [
          newStudentRecord.id,
          newStudentRecord.fullName,
          newStudentRecord.gender,
          newStudentRecord.age,
          newStudentRecord.height,
          newStudentRecord.phone,
          newStudentRecord.address,
          newStudentRecord.dateOfBirth,
          newStudentRecord.healthGoal,
          JSON.stringify(newStudentRecord.targetMetrics),
          newStudentRecord.avatarUrl,
          newStudentRecord.trainerId || null,
          newStudentRecord.trainerName || null,
          newStudentRecord.joinDate,
          new Date().toISOString(),
        ]
      );

      if (shouldCreateAccount) {
        await client.query(
          `INSERT INTO users (id, username, password, full_name, role, phone, student_id, trainer_id, avatar_url)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (username) DO UPDATE SET
             password = EXCLUDED.password,
             full_name = EXCLUDED.full_name,
             phone = EXCLUDED.phone,
             student_id = EXCLUDED.student_id,
             trainer_id = EXCLUDED.trainer_id`,
          [
            `user-${newStudentRecord.id}`,
            initialUsername,
            initialPassword,
            newStudentRecord.fullName,
            'student',
            newStudentRecord.phone,
            newStudentRecord.id,
            newStudentRecord.trainerId || null,
            newStudentRecord.avatarUrl,
          ]
        );
      }

      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    return res.status(201).json(
      shouldCreateAccount
        ? { ...newStudentRecord, initialUsername, initialPassword }
        : newStudentRecord
    );
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/students/:id', async (req, res) => {
  try {
    await ensureDbReady();

    const { id } = req.params;
    const s = req.body;
    const shouldCreateAccount = s.createAccount === true;
    const initialUsername = String(s.initialUsername || s.phone || id).trim();
    const initialPassword = String(s.initialPassword || '123').trim();

    let resolvedTrainerName = s.trainerName !== undefined ? String(s.trainerName) : '';
    if (s.trainerId && !resolvedTrainerName) {
      const trRes = await pool.query('SELECT full_name FROM users WHERE id = $1', [s.trainerId]);
      if (trRes.rows.length > 0) {
        resolvedTrainerName = trRes.rows[0].full_name;
      }
    }

    if (shouldCreateAccount) {
      const existingAcc = await pool.query('SELECT id FROM users WHERE student_id = $1', [id]);
      if (existingAcc.rows.length === 0) {
        const dupUser = await pool.query(
          'SELECT id, student_id FROM users WHERE LOWER(username) = LOWER($1)',
          [initialUsername]
        );
        if (dupUser.rows.length > 0 && dupUser.rows[0].student_id !== id) {
          return res.status(400).json({
            error: `Tên đăng nhập "${initialUsername}" đã tồn tại trong Database! Vui lòng chọn tên đăng nhập khác.`,
          });
        }
      }
    }

    const ageNum = Number(s.age) || 25;
    const safeDob =
      s.dateOfBirth && String(s.dateOfBirth).trim()
        ? s.dateOfBirth
        : `${new Date().getFullYear() - ageNum}-01-01`;

    const safeJoinDate =
      s.joinDate && String(s.joinDate).trim() ? String(s.joinDate).trim() : null;

    const { createAccount: _ca, initialUsername: _iu, initialPassword: _ip, ...cleanBody } = s;
    const updatedStudent = {
      ...cleanBody,
      id,
      dateOfBirth: safeDob,
      trainerId: s.trainerId || '',
      trainerName: resolvedTrainerName,
      joinDate: safeJoinDate || '',
      targetMetrics: compactJson(s.targetMetrics),
    };

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const result = await client.query(
        `UPDATE students SET
          full_name = $1, gender = $2, age = $3, height = $4, phone = $5,
          address = $6, date_of_birth = $7, health_goal = $8, target_metrics = $9, avatar_url = $10,
          trainer_id = $11, trainer_name = $12, join_date = $13
         WHERE id = $14
         RETURNING id`,
        [
          s.fullName,
          s.gender,
          ageNum,
          s.height,
          s.phone,
          s.address || '',
          safeDob,
          s.healthGoal,
          JSON.stringify(compactJson(s.targetMetrics)),
          s.avatarUrl || '',
          s.trainerId || null,
          resolvedTrainerName || null,
          safeJoinDate,
          id,
        ]
      );

      if (result.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Không tìm thấy hồ sơ học viên trong Database!' });
      }

      const existingAcc = await client.query('SELECT id FROM users WHERE student_id = $1', [id]);
      if (existingAcc.rows.length > 0) {
        await client.query(
          `UPDATE users SET full_name = $1, phone = $2, trainer_id = $3 WHERE student_id = $4`,
          [s.fullName, s.phone || '', s.trainerId || null, id]
        );
      } else if (shouldCreateAccount) {
        await client.query(
          `INSERT INTO users (id, username, password, full_name, role, phone, student_id, trainer_id, avatar_url)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            `user-${id}`,
            initialUsername,
            initialPassword,
            s.fullName,
            'student',
            s.phone || '',
            id,
            s.trainerId || null,
            s.avatarUrl || '',
          ]
        );
      }

      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    return res.json(updatedStudent);
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/students/:id', async (req, res) => {
  try {
    await ensureDbReady();

    const { id } = req.params;
    await pool.query('DELETE FROM students WHERE id = $1', [id]);
    await pool.query('DELETE FROM users WHERE student_id = $1', [id]);
    return res.json({ success: true, deletedId: id });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Health Metrics API (Strictly Stored in PostgreSQL Database)
app.get('/api/metrics', async (req, res) => {
  try {
    await ensureDbReady();
    const { studentId } = req.query;
    const query = studentId
      ? 'SELECT * FROM health_metrics WHERE student_id = $1 ORDER BY timestamp ASC'
      : 'SELECT * FROM health_metrics ORDER BY timestamp ASC';
    const params = studentId ? [studentId] : [];
    const result = await pool.query(query, params);
    return res.json(result.rows.map(mapMetricRow));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.post('/api/metrics', async (req, res) => {
  try {
    await ensureDbReady();
    const m = req.body || {};
    const abdomenRaw =
      m.abdomen !== undefined && m.abdomen !== null && m.abdomen !== '' ? Number(m.abdomen) : null;
    const thighRaw =
      m.thigh !== undefined && m.thigh !== null && m.thigh !== '' ? Number(m.thigh) : null;

    if (abdomenRaw !== null && (!Number.isFinite(abdomenRaw) || abdomenRaw < 20 || abdomenRaw > 250)) {
      return res.status(400).json({ error: 'Vòng bụng không hợp lệ (20 - 250 cm).' });
    }
    if (thighRaw !== null && (!Number.isFinite(thighRaw) || thighRaw < 15 || thighRaw > 150)) {
      return res.status(400).json({ error: 'Vòng đùi không hợp lệ (15 - 150 cm).' });
    }

    const abdomen = abdomenRaw !== null ? Number(abdomenRaw.toFixed(1)) : null;
    const thigh = thighRaw !== null ? Number(thighRaw.toFixed(1)) : null;
    const bodyType = String(m.bodyType || 'Tiêu chuẩn').trim();

    const cleanMetric = {
      ...m,
      bodyType,
      abdomen: abdomen ?? undefined,
      thigh: thigh ?? undefined,
      notes: String(m.notes || '').trim(),
    };

    await pool.query(
      `INSERT INTO health_metrics
       (id, student_id, date, timestamp, weight, subcutaneous_fat, bone_calcium, body_water, muscle_mass, body_type, bmr, biological_age, visceral_fat, abdomen, waist, thigh, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT (id) DO UPDATE SET
         date = EXCLUDED.date,
         timestamp = EXCLUDED.timestamp,
         weight = EXCLUDED.weight,
         subcutaneous_fat = EXCLUDED.subcutaneous_fat,
         bone_calcium = EXCLUDED.bone_calcium,
         body_water = EXCLUDED.body_water,
         muscle_mass = EXCLUDED.muscle_mass,
         body_type = EXCLUDED.body_type,
         bmr = EXCLUDED.bmr,
         biological_age = EXCLUDED.biological_age,
         visceral_fat = EXCLUDED.visceral_fat,
         abdomen = EXCLUDED.abdomen,
         waist = EXCLUDED.waist,
         thigh = EXCLUDED.thigh,
         notes = EXCLUDED.notes`,
      [
        m.id,
        m.studentId,
        m.date,
        m.timestamp,
        m.weight,
        m.subcutaneousFat,
        m.boneCalcium,
        m.bodyWater,
        m.muscleMass,
        bodyType,
        m.bmr,
        m.biologicalAge,
        m.visceralFat,
        abdomen,
        m.waist,
        thigh,
        cleanMetric.notes,
      ]
    );

    return res.status(201).json(cleanMetric);
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/metrics/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const { id } = req.params;
    const m = req.body || {};

    const existingRes = await pool.query('SELECT * FROM health_metrics WHERE id = $1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy bản ghi chỉ số cần chỉnh sửa.' });
    }
    const existing = existingRes.rows[0];

    const date = String(m.date || (existing.date ? new Date(existing.date).toISOString().split('T')[0] : '')).trim();
    const timestamp = Number(m.timestamp) || new Date(date).getTime() || Number(existing.timestamp);
    const weight = Number(m.weight);
    const subcutaneousFat = Number(m.subcutaneousFat);
    const boneCalcium = Number(m.boneCalcium);
    const bodyWater = Number(m.bodyWater);
    const muscleMass = Number(m.muscleMass);
    const bodyType = String(m.bodyType || existing.body_type || 'Tiêu chuẩn').trim();
    const bmr = parseInt(String(m.bmr), 10);
    const biologicalAge = parseInt(String(m.biologicalAge), 10);
    const visceralFat = Number(m.visceralFat);
    const waist = Number(m.waist ?? existing.waist ?? 80);
    const abdomen =
      m.abdomen !== undefined && m.abdomen !== null && m.abdomen !== '' ? Number(m.abdomen) : null;
    const thigh =
      m.thigh !== undefined && m.thigh !== null && m.thigh !== '' ? Number(m.thigh) : null;
    const notes = String(m.notes ?? '').trim();

    if (
      !date ||
      !Number.isFinite(weight) || weight < 10 || weight > 300 ||
      !Number.isFinite(subcutaneousFat) || subcutaneousFat < 1 || subcutaneousFat > 60 ||
      !Number.isFinite(boneCalcium) || boneCalcium < 0.5 || boneCalcium > 10 ||
      !Number.isFinite(bodyWater) || bodyWater < 20 || bodyWater > 80 ||
      !Number.isFinite(muscleMass) || muscleMass < 5 || muscleMass > 150 ||
      !Number.isFinite(bmr) || bmr < 500 || bmr > 5000 ||
      !Number.isFinite(biologicalAge) || biologicalAge < 1 || biologicalAge > 120 ||
      !Number.isFinite(visceralFat) || visceralFat < 1 || visceralFat > 30 ||
      !Number.isFinite(waist) || waist < 20 || waist > 250 ||
      (abdomen !== null && (!Number.isFinite(abdomen) || abdomen < 20 || abdomen > 250)) ||
      (thigh !== null && (!Number.isFinite(thigh) || thigh < 15 || thigh > 150))
    ) {
      return res.status(400).json({ error: 'Giá trị chỉ số không hợp lệ. Vui lòng kiểm tra lại (mỡ nội tạng từ 1.0 - 30.0, số đo 3 vòng hợp lệ).' });
    }

    const updateRes = await pool.query(
      `UPDATE health_metrics
       SET date = $1,
           timestamp = $2,
           weight = $3,
           subcutaneous_fat = $4,
           bone_calcium = $5,
           body_water = $6,
           muscle_mass = $7,
           body_type = $8,
           bmr = $9,
           biological_age = $10,
           visceral_fat = $11,
           abdomen = $12,
           waist = $13,
           thigh = $14,
           notes = $15
       WHERE id = $16
       RETURNING *`,
      [
        date,
        timestamp,
        Number(weight.toFixed(2)),
        Number(subcutaneousFat.toFixed(1)),
        Number(boneCalcium.toFixed(1)),
        Number(bodyWater.toFixed(1)),
        Number(muscleMass.toFixed(2)),
        bodyType,
        bmr,
        biologicalAge,
        Number(visceralFat.toFixed(1)),
        abdomen !== null ? Number(abdomen.toFixed(1)) : null,
        Number(waist.toFixed(1)),
        thigh !== null ? Number(thigh.toFixed(1)) : null,
        notes,
        id,
      ]
    );

    return res.json(mapMetricRow(updateRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/metrics/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const { id } = req.params;
    await pool.query('DELETE FROM health_metrics WHERE id = $1', [id]);
    await pool.query('DELETE FROM ai_advices WHERE metric_record_id = $1', [id]);
    return res.json({ success: true, deletedId: id });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// AI Advices API (Strictly Stored in PostgreSQL Database)
app.get('/api/advices', async (req, res) => {
  try {
    await ensureDbReady();
    const { studentId } = req.query;
    const query = studentId
      ? 'SELECT * FROM ai_advices WHERE student_id = $1 ORDER BY date DESC'
      : 'SELECT * FROM ai_advices ORDER BY date DESC';
    const params = studentId ? [studentId] : [];
    const result = await pool.query(query, params);
    return res.json(result.rows.map(mapAdviceRow));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.post('/api/advices', async (req, res) => {
  try {
    await ensureDbReady();
    const a = req.body;
    await pool.query(
      `INSERT INTO ai_advices (
         id, student_id, metric_record_id, date, status, ai_draft_content,
         trainer_edited_content, trainer_note, approved_at,
         source, model_name, prompt_hash, error_note
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (id) DO UPDATE SET
         ai_draft_content = EXCLUDED.ai_draft_content,
         trainer_edited_content = EXCLUDED.trainer_edited_content,
         approved_at = EXCLUDED.approved_at,
         source = EXCLUDED.source,
         model_name = EXCLUDED.model_name,
         prompt_hash = EXCLUDED.prompt_hash,
         error_note = EXCLUDED.error_note`,
      [
        a.id,
        a.studentId,
        a.metricRecordId,
        a.date,
        a.status,
        JSON.stringify(a.aiDraftContent),
        a.trainerEditedContent || null,
        a.trainerNote || null,
        a.approvedAt || null,
        a.source === 'gemini-ai' ? 'gemini-ai' : 'fallback-rule',
        a.modelName || null,
        a.promptHash || null,
        a.errorNote || null,
      ]
    );
    return res.status(201).json(a);
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/advices/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const { id } = req.params;
    const a = req.body;
    await pool.query(
      `UPDATE ai_advices SET
        status = COALESCE($1, status),
        ai_draft_content = COALESCE($2, ai_draft_content),
        trainer_edited_content = $3,
        trainer_note = $4,
        approved_at = $5,
        source = COALESCE($6, source),
        model_name = $7,
        prompt_hash = COALESCE($8, prompt_hash),
        error_note = $9
       WHERE id = $10`,
      [
        a.status,
        a.aiDraftContent ? JSON.stringify(a.aiDraftContent) : null,
        a.trainerEditedContent,
        a.trainerNote,
        a.approvedAt,
        a.source || null,
        a.modelName ?? null,
        a.promptHash || null,
        a.errorNote ?? null,
        id,
      ]
    );
    return res.json(a);
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// ============================================================
// AI LAYER: Rate Limit (Serverless-safe PostgreSQL) & Endpoints
// ============================================================

const AI_HOURLY_RATE_LIMIT = 80;

function resolveActorKey(req: express.Request): string {
  const headerUser = req.headers['x-auth-username'];
  if (typeof headerUser === 'string' && headerUser.trim()) {
    return `user:${headerUser.trim().slice(0, 80)}`;
  }
  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    typeof forwarded === 'string'
      ? forwarded.split(',')[0].trim()
      : req.socket.remoteAddress || 'unknown';
  return `ip:${ip.slice(0, 80)}`;
}

async function checkAndLogAiRateLimit(
  actorKey: string,
  endpoint: string
): Promise<{ allowed: boolean; remaining: number }> {
  try {
    await ensureDbReady();
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM ai_usage_logs
       WHERE actor_key = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
      [actorKey]
    );
    const currentCount = countRes.rows[0]?.cnt || 0;
    if (currentCount >= AI_HOURLY_RATE_LIMIT) {
      return { allowed: false, remaining: 0 };
    }
    return { allowed: true, remaining: Math.max(0, AI_HOURLY_RATE_LIMIT - currentCount - 1) };
  } catch {
    // Do not block AI if usage log table temporarily unavailable
    return { allowed: true, remaining: AI_HOURLY_RATE_LIMIT };
  }
}

async function recordAiUsage(actorKey: string, endpoint: string, modelName?: string): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO ai_usage_logs (actor_key, endpoint, model_name) VALUES ($1, $2, $3)`,
      [actorKey, endpoint, modelName || null]
    );
  } catch {
    // Non-critical telemetry insert
  }
}

async function loadStudentContextFromDb(studentId: string) {
  await ensureDbReady();
  const studentRes = await pool.query('SELECT * FROM students WHERE id = $1 LIMIT 1', [studentId]);
  if (studentRes.rows.length === 0) {
    return null;
  }
  const student = mapStudentRow(studentRes.rows[0]);
  const [metricsRes, advicesRes, mealsRes] = await Promise.all([
    pool.query(
      'SELECT * FROM health_metrics WHERE student_id = $1 ORDER BY timestamp ASC',
      [studentId]
    ),
    pool.query(
      'SELECT * FROM ai_advices WHERE student_id = $1 ORDER BY date DESC, created_at DESC LIMIT 3',
      [studentId]
    ),
    pool.query(
      'SELECT * FROM meal_logs WHERE student_id = $1 ORDER BY date DESC, created_at DESC LIMIT 10',
      [studentId]
    ),
  ]);

  const metrics = metricsRes.rows.map(mapMetricRow);
  const advices = advicesRes.rows.map(mapAdviceRow);
  const meals = mealsRes.rows.map(mapMealRow);
  const latestMetric = metrics[metrics.length - 1];
  const previousMetric = metrics.length > 1 ? metrics[metrics.length - 2] : undefined;
  const calorieAnalysis = latestMetric
    ? calculateCalorieGoalBreakdown(
        latestMetric.bmr,
        latestMetric.weight,
        student,
        1.375,
        latestMetric.visceralFat
      )
    : calculateCalorieGoalBreakdown(1550, student.targetMetrics?.targetWeight || 65, student, 1.375);
  const anomalies = latestMetric ? detectAnomalies(student, latestMetric, metrics) : [];

  return {
    student,
    metrics,
    latestMetric,
    previousMetric,
    advices,
    meals,
    calorieAnalysis,
    anomalies,
  };
}

// Public AI configuration status (never exposes secrets)
app.get('/api/ai/status', (_req, res) => {
  return res.json({
    configured: Boolean(getGeminiApiKey()),
    primaryModel: PRIMARY_AI_MODEL,
    fallbackModel: FALLBACK_AI_MODEL,
    modelChain: AI_MODEL_CHAIN,
  });
});

// 1. AI Health Analysis Endpoint (with prompt_hash cache + dual-model failover)
app.post('/api/ai/analyze-health', async (req, res) => {
  try {
    const { student, metric, previousMetric, force } = req.body || {};
    if (!student || !metric) {
      return res.status(400).json({ error: 'Thiếu dữ liệu học viên hoặc chỉ số đo lường.' });
    }

    const calorieAnalysis = calculateCalorieGoalBreakdown(
      metric.bmr,
      metric.weight,
      student,
      1.375,
      metric.visceralFat
    );

    const promptHash = computePromptHash({
      student: {
        id: student.id,
        gender: student.gender,
        age: student.age,
        height: student.height,
        healthGoal: student.healthGoal,
        targetWeight: student.targetMetrics?.targetWeight,
        targetDurationWeeks: student.targetMetrics?.targetDurationWeeks,
        targetVisceralFat: student.targetMetrics?.targetVisceralFat,
      },
      metric: {
        date: metric.date,
        weight: metric.weight,
        subcutaneousFat: metric.subcutaneousFat,
        boneCalcium: metric.boneCalcium,
        bodyWater: metric.bodyWater,
        muscleMass: metric.muscleMass,
        bodyType: metric.bodyType,
        bmr: metric.bmr,
        biologicalAge: metric.biologicalAge,
        visceralFat: metric.visceralFat,
        waist: metric.waist,
      },
      previousMetric: previousMetric
        ? {
            date: previousMetric.date,
            weight: previousMetric.weight,
            muscleMass: previousMetric.muscleMass,
            subcutaneousFat: previousMetric.subcutaneousFat,
            bodyWater: previousMetric.bodyWater,
            visceralFat: previousMetric.visceralFat,
            biologicalAge: previousMetric.biologicalAge,
          }
        : null,
    });

    // Check PostgreSQL prompt_hash cache unless trainer explicitly forced re-analysis
    if (!force && student.id) {
      try {
        await ensureDbReady();
        const cachedRes = await pool.query(
          `SELECT ai_draft_content, model_name FROM ai_advices
           WHERE student_id = $1 AND prompt_hash = $2 AND source = 'gemini-ai'
           ORDER BY created_at DESC LIMIT 1`,
          [student.id, promptHash]
        );
        if (cachedRes.rows.length > 0 && cachedRes.rows[0].ai_draft_content) {
          const cachedAnalysis = cachedRes.rows[0].ai_draft_content;
          cachedAnalysis.calorieAnalysis = calorieAnalysis;
          cachedAnalysis.calorieTargetKcal = calorieAnalysis.targetDailyCalories;
          return res.json({
            success: true,
            analysis: cachedAnalysis,
            source: 'gemini-ai',
            modelName: cachedRes.rows[0].model_name || PRIMARY_AI_MODEL,
            fellBack: false,
            cached: true,
            promptHash,
          });
        }
      } catch {
        // Proceed to fresh Gemini call if cache lookup fails
      }
    }

    const actorKey = resolveActorKey(req);
    const rateCheck = await checkAndLogAiRateLimit(actorKey, 'analyze-health');
    if (!rateCheck.allowed) {
      return res.status(429).json({
        success: false,
        fallbackRequired: true,
        code: 'RATE_LIMITED',
        error: 'Bạn đã đạt giới hạn lượt phân tích AI trong giờ. Vui lòng thử lại sau ít phút.',
        calorieAnalysis,
      });
    }

    const userPrompt = `
HỌC VIÊN: ${student.fullName} (${student.gender}, ${student.age} tuổi, ${student.height}m).
Mục tiêu sức khỏe: "${student.healthGoal}".
CƠ SỞ TÍNH CALO (4 YẾU TỐ):
- Cân nặng hiện tại: ${calorieAnalysis.currentWeightKg} kg
- Cân nặng mong muốn: ${calorieAnalysis.targetWeightKg} kg (${calorieAnalysis.mode === 'weight_loss' ? `Giảm ${calorieAnalysis.weightDiffKg} kg` : calorieAnalysis.mode === 'weight_gain' ? `Tăng +${calorieAnalysis.weightDiffKg} kg` : 'Duy trì cân nặng'})
- Thời gian mong muốn đạt mục tiêu: ${calorieAnalysis.durationWeeks} tuần (${calorieAnalysis.durationDays} ngày)
- Mức mỡ nội tạng hiện tại: Cấp ${metric.visceralFat}${calorieAnalysis.targetVisceralFat ? ` (Mục tiêu: Cấp ${calorieAnalysis.targetVisceralFat})` : ''}
- BMR nghỉ ngơi: ${calorieAnalysis.bmr} Kcal/ngày • TDEE tiêu hao: ${calorieAnalysis.tdee} Kcal/ngày
- Chênh lệch năng lượng mỗi ngày (bao gồm điều chỉnh mỡ nội tạng): ${calorieAnalysis.dailyCalorieAdjustment > 0 ? `+${calorieAnalysis.dailyCalorieAdjustment}` : calorieAnalysis.dailyCalorieAdjustment} Kcal/ngày
- ${calorieAnalysis.label}: ${calorieAnalysis.targetDailyCalories} Kcal/ngày (Đạm: ${calorieAnalysis.recommendedMacros.proteinGrams}g, Tinh bột: ${calorieAnalysis.recommendedMacros.carbsGrams}g, Chất béo: ${calorieAnalysis.recommendedMacros.fatGrams}g).

LẦN ĐO HIỆN TẠI (${metric.date}):
- Cân nặng: ${metric.weight}kg, Mỡ dưới da: ${metric.subcutaneousFat}%, Khối lượng xương: ${metric.boneCalcium}kg, Lượng nước: ${metric.bodyWater}%, Cơ bắp: ${metric.muscleMass}kg, Thể hình: "${metric.bodyType}", BMR: ${metric.bmr} Kcal, Tuổi sinh học: ${metric.biologicalAge} tuổi, Mỡ nội tạng: Cấp ${metric.visceralFat}, Vòng eo: ${metric.waist}cm.
${previousMetric ? `LẦN ĐO TRƯỚC (${previousMetric.date}): Cân nặng: ${previousMetric.weight}kg, Cơ bắp: ${previousMetric.muscleMass}kg, Mỡ dưới da: ${previousMetric.subcutaneousFat}%, Lượng nước: ${previousMetric.bodyWater}%, Mỡ nội tạng: Cấp ${previousMetric.visceralFat}, Tuổi sinh học: ${previousMetric.biologicalAge} tuổi.` : 'Lần đo đầu tiên (chưa có dữ liệu lần trước — hãy ghi nhận đây là mốc chuẩn baseline).'}

YÊU CẦU: Trả về JSON theo đúng 3 phần bắt buộc:
1. warningMetrics: Danh sách các chỉ số bất thường kèm rủi ro cần lưu ý.
2. deepAssessment: Đánh giá chuyên sâu gồm 4 thẻ có cấu trúc (overview, body_matrix, visceral_and_aging, progress_comparison) và mảng key_actions (2–3 gạch đầu dòng ưu tiên hành động ngắn gọn).
   - Mỗi thẻ gồm: badge_text (2–4 chữ), badge_tone ("positive" | "neutral" | "warning" | "alert"), analysis (2–4 câu súc tích, dùng **...** để in đậm con số và từ khóa quan trọng, có liên kết nguyên nhân - kết quả giữa các chỉ số), action_tip (1 câu gợi ý hành động cụ thể, ngắn gọn).
   - Đối chiếu ngưỡng tham chiếu theo giới tính (${student.gender}) & độ tuổi (${student.age} tuổi), đánh giá rõ Thấp / Đạt chuẩn / Hơi cao / Cao (đặc biệt tỷ lệ nước cơ thể và mỡ dưới da).
   - Dùng thuật ngữ "khối lượng xương" (không dùng "canxi xương"). Không khẳng định y khoa tuyệt đối; dùng diễn đạt an toàn (vd: "nguy cơ rối loạn chuyển hóa liên quan đến mỡ nội tạng hiện ở mức thấp"). Tránh lỗi dư dấu chấm (..).
3. actionRecommendations: Khuyến nghị hành động định lượng cụ thể về Dinh dưỡng (phải phân tích rõ mức Calo tối đa nạp mỗi ngày nếu giảm cân hoặc tối thiểu nạp mỗi ngày nếu tăng cân dựa trên cân nặng hiện tại ${calorieAnalysis.currentWeightKg}kg, cân nặng mục tiêu ${calorieAnalysis.targetWeightKg}kg, thời gian ${calorieAnalysis.durationWeeks} tuần và mức mỡ nội tạng cấp ${metric.visceralFat}), Tập luyện, Lối sống & Chuyển hóa.`;

    try {
      const result = await generateJsonWithFallback<any>({
        contents: userPrompt,
        config: {
          systemInstruction: `Bạn là Chuyên gia phân tích chỉ số cơ thể (BIA) và Huấn luyện viên thể hình chuyên nghiệp tại Trạm Tập.
GIỌNG ĐIỆU: Gần gũi, khích lệ nhưng khách quan, dễ hiểu với người không chuyên.
QUY TẮC BẮT BUỘC:
1. Đối chiếu ngưỡng tham chiếu theo giới tính & độ tuổi để đánh giá rõ Thấp / Đạt chuẩn / Hơi cao / Cao (đặc biệt tỷ lệ nước cơ thể và mỡ dưới da).
2. Liên kết nguyên nhân - kết quả giữa các thẻ trong Phần 2 (deepAssessment), tuyệt đối không mâu thuẫn: nếu cơ bắp tốt nhưng tuổi sinh học cao hơn tuổi thực, hãy giải thích xem có phải do thiếu nước hoặc mỡ dưới da cao làm giảm hiệu suất chuyển hóa không.
3. Nếu có lần đo trước, phân tích ý nghĩa xu hướng (ví dụ: cân nặng giảm + cơ tăng + mỡ giảm = quá trình tăng cơ giảm mỡ hiệu quả). Nếu là lần đo đầu tiên, ghi nhận mốc chuẩn (baseline).
4. Chuẩn hóa thuật ngữ: dùng "khối lượng xương" thay cho "canxi xương". KHÔNG dùng khẳng định y khoa tuyệt đối (như "bảo vệ an toàn khỏi các bệnh chuyển hóa", "không ghi nhận nguy cơ bệnh lý cấp tính"); thay bằng diễn đạt an toàn như "nguy cơ rối loạn chuyển hóa liên quan đến mỡ nội tạng hiện ở mức thấp". Kiểm tra kỹ chính tả và dấu câu (không dư "..").
5. Phần 1 (warningMetrics) và Phần 3 (actionRecommendations) giữ đầy đủ định lượng Protein/Carb/Fat, Calo trần/sàn, bài tập kháng lực/Cardio Zone 2, lượng nước 40ml/kg.`,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              warningMetrics: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING },
                    value: { type: Type.STRING },
                    standard: { type: Type.STRING },
                    level: { type: Type.STRING, enum: ['danger', 'warning', 'safe'] },
                    risk: { type: Type.STRING },
                  },
                  required: ['name', 'value', 'standard', 'level', 'risk'],
                },
              },
              deepAssessment: {
                type: Type.OBJECT,
                properties: {
                  overview: {
                    type: Type.OBJECT,
                    properties: {
                      badge_text: { type: Type.STRING },
                      badge_tone: { type: Type.STRING, enum: ['positive', 'neutral', 'warning', 'alert'] },
                      analysis: { type: Type.STRING },
                      action_tip: { type: Type.STRING },
                    },
                    required: ['badge_text', 'badge_tone', 'analysis', 'action_tip'],
                  },
                  body_matrix: {
                    type: Type.OBJECT,
                    properties: {
                      badge_text: { type: Type.STRING },
                      badge_tone: { type: Type.STRING, enum: ['positive', 'neutral', 'warning', 'alert'] },
                      analysis: { type: Type.STRING },
                      action_tip: { type: Type.STRING },
                    },
                    required: ['badge_text', 'badge_tone', 'analysis', 'action_tip'],
                  },
                  visceral_and_aging: {
                    type: Type.OBJECT,
                    properties: {
                      badge_text: { type: Type.STRING },
                      badge_tone: { type: Type.STRING, enum: ['positive', 'neutral', 'warning', 'alert'] },
                      analysis: { type: Type.STRING },
                      action_tip: { type: Type.STRING },
                    },
                    required: ['badge_text', 'badge_tone', 'analysis', 'action_tip'],
                  },
                  progress_comparison: {
                    type: Type.OBJECT,
                    properties: {
                      badge_text: { type: Type.STRING },
                      badge_tone: { type: Type.STRING, enum: ['positive', 'neutral', 'warning', 'alert'] },
                      analysis: { type: Type.STRING },
                      action_tip: { type: Type.STRING },
                    },
                    required: ['badge_text', 'badge_tone', 'analysis', 'action_tip'],
                  },
                  key_actions: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                },
                required: [
                  'overview',
                  'body_matrix',
                  'visceral_and_aging',
                  'progress_comparison',
                  'key_actions',
                ],
              },
              actionRecommendations: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    area: {
                      type: Type.STRING,
                      enum: ['Dinh dưỡng', 'Tập luyện', 'Lối sống & Chuyển hóa'],
                    },
                    action: { type: Type.STRING },
                    target: { type: Type.STRING },
                    notes: { type: Type.STRING },
                  },
                  required: ['area', 'action', 'target'],
                },
              },
              summary: { type: Type.STRING },
              nutritionAdvice: { type: Type.STRING },
              workoutAdvice: { type: Type.STRING },
              lifestyleTip: { type: Type.STRING },
              waterTargetLiters: { type: Type.NUMBER },
              calorieTargetKcal: { type: Type.INTEGER },
            },
            required: [
              'warningMetrics',
              'deepAssessment',
              'actionRecommendations',
              'summary',
              'nutritionAdvice',
              'workoutAdvice',
              'lifestyleTip',
              'waterTargetLiters',
              'calorieTargetKcal',
            ],
          },
        },
        validator: (parsed) => Boolean(parsed && Array.isArray(parsed.warningMetrics)),
      });

      const parsed = result.data;
      parsed.calorieAnalysis = calorieAnalysis;
      parsed.calorieTargetKcal = calorieAnalysis.targetDailyCalories;

      await recordAiUsage(actorKey, 'analyze-health', result.modelName);

      return res.json({
        success: true,
        analysis: parsed,
        source: 'gemini-ai',
        modelName: result.modelName,
        fellBack: result.fellBack,
        cached: false,
        promptHash,
      });
    } catch (aiErr) {
      const classified = classifyGeminiError(aiErr);
      return res.status(classified.status).json({
        success: false,
        fallbackRequired: true,
        code: classified.code,
        error: classified.message,
        retryable: classified.retryable,
        calorieAnalysis,
        promptHash,
      });
    }
  } catch (err: unknown) {
    return res.status(500).json({ error: getErrMessage(err) });
  }
});

// 2. AI Meal Analyzer Endpoint (Multimodal image + text -> Calo/Macros)
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

app.post('/api/ai/analyze-meal', async (req, res) => {
  try {
    const { studentId, mealType, description, imageBase64, mimeType, date } = req.body || {};

    if (!studentId || typeof studentId !== 'string') {
      return res.status(400).json({ error: 'Thiếu mã học viên (studentId).' });
    }

    const cleanDesc = typeof description === 'string' ? description.trim().slice(0, 1000) : '';
    const hasImage = typeof imageBase64 === 'string' && imageBase64.trim().length > 0;
    if (!cleanDesc && !hasImage) {
      return res.status(400).json({
        error: 'Vui lòng tải ảnh bữa ăn hoặc nhập mô tả món ăn để AI phân tích.',
      });
    }

    if (hasImage) {
      if (!mimeType || !ALLOWED_IMAGE_MIMES.has(mimeType)) {
        return res.status(400).json({
          error: 'Định dạng ảnh không hỗ trợ. Chỉ chấp nhận JPG, PNG hoặc WebP.',
        });
      }
      if (imageBase64.length > 5_500_000) {
        return res.status(400).json({
          error: 'Ảnh quá lớn. Vui lòng chọn ảnh nhỏ hơn 4MB.',
        });
      }
    }

    const ctx = await loadStudentContextFromDb(studentId);
    if (!ctx) {
      return res.status(404).json({ error: 'Không tìm thấy hồ sơ học viên.' });
    }

    const actorKey = resolveActorKey(req);
    const rateCheck = await checkAndLogAiRateLimit(actorKey, 'analyze-meal');
    if (!rateCheck.allowed) {
      return res.status(429).json({
        error: 'Bạn đã đạt giới hạn lượt phân tích AI trong giờ. Vui lòng thử lại sau.',
      });
    }

    const targetDate = typeof date === 'string' && date ? date : new Date().toISOString().split('T')[0];
    const todayMeals = ctx.meals.filter(
      (m) => m.date === targetDate && m.mealType !== 'Phiếu ăn 30 ngày'
    );
    const consumedTodayKcal = todayMeals.reduce((sum, m) => sum + (m.estimatedCalories || 0), 0);
    const remainingKcal = Math.max(
      0,
      ctx.calorieAnalysis.targetDailyCalories - consumedTodayKcal
    );

    const promptText = `
HỒ SƠ HỌC VIÊN: ${ctx.student.fullName} (${ctx.student.gender}, ${ctx.student.age} tuổi).
Mục tiêu: "${ctx.student.healthGoal}".
- Chỉ tiêu Calo ngày: ${ctx.calorieAnalysis.targetDailyCalories} Kcal (Đạm: ${ctx.calorieAnalysis.recommendedMacros.proteinGrams}g, Carb: ${ctx.calorieAnalysis.recommendedMacros.carbsGrams}g, Fat: ${ctx.calorieAnalysis.recommendedMacros.fatGrams}g).
- Đã nạp hôm nay (${targetDate}): ${consumedTodayKcal} Kcal. Còn lại: ${remainingKcal} Kcal.
- Mỡ nội tạng gần nhất: ${ctx.latestMetric ? `Cấp ${ctx.latestMetric.visceralFat}` : 'Chưa rõ'}.

LOẠI BỮA ĂN: ${mealType || 'Bữa trưa'}.
MÔ TẢ TỪ NGƯỜI DÙNG: ${cleanDesc || '(Người dùng chỉ gửi ảnh, hãy nhận diện món ăn trong ảnh)'}.

YÊU CẦU:
1. Nhận diện chi tiết từng món ăn Việt Nam/quốc tế trong ảnh hoặc mô tả, ước lượng khẩu phần hợp lý (theo bát/đĩa/gram).
2. Tính tổng Calo, Protein (g), Carbs (g), Fat (g) sát thực tế dinh dưỡng.
3. Chấm điểm phù hợp (healthScore 1-10) và verdict ("phu_hop" | "hoi_du_calo" | "thieu_dam" | "can_dieu_chinh").
4. Viết nutritionAdvice (2-3 câu ngắn gọn, thực tế) đối chiếu trực tiếp với hạn mức Calo còn lại (${remainingKcal} Kcal) và mỡ nội tạng của học viên.
5. Viết suggestedSwap (1 câu gợi ý điều chỉnh nhỏ để bữa ăn tối ưu hơn).`;

    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
    if (hasImage) {
      const strippedBase64 = imageBase64.replace(/^data:image\/[a-zA-Z+]+;base64,/, '').trim();
      parts.push({
        inlineData: {
          mimeType,
          data: strippedBase64,
        },
      });
    }
    parts.push({ text: promptText });

    const result = await generateJsonWithFallback<any>({
      contents: { parts },
      config: {
        systemInstruction:
          'Bạn là Chuyên gia Dinh dưỡng Thể thao am hiểu sâu món ăn Việt Nam (cơm tấm, phở, bún bò, ức gà, trứng, rau luộc, thực phẩm bổ sung...). Luôn ước lượng định lượng chính xác, thực tế, dễ hiểu và khích lệ học viên.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            foodSummary: { type: Type.STRING },
            items: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING },
                  portion: { type: Type.STRING },
                  calories: { type: Type.INTEGER },
                  protein: { type: Type.NUMBER },
                  carbs: { type: Type.NUMBER },
                  fat: { type: Type.NUMBER },
                },
                required: ['name', 'portion', 'calories', 'protein', 'carbs', 'fat'],
              },
            },
            totalCalories: { type: Type.INTEGER },
            protein: { type: Type.NUMBER },
            carbs: { type: Type.NUMBER },
            fat: { type: Type.NUMBER },
            healthScore: { type: Type.INTEGER },
            verdict: {
              type: Type.STRING,
              enum: ['phu_hop', 'hoi_du_calo', 'thieu_dam', 'can_dieu_chinh'],
            },
            nutritionAdvice: { type: Type.STRING },
            suggestedSwap: { type: Type.STRING },
          },
          required: [
            'foodSummary',
            'items',
            'totalCalories',
            'protein',
            'carbs',
            'fat',
            'healthScore',
            'verdict',
            'nutritionAdvice',
          ],
        },
      },
      validator: (parsed) => Boolean(parsed && typeof parsed.totalCalories === 'number' && Array.isArray(parsed.items)),
    });

    await recordAiUsage(actorKey, 'analyze-meal', result.modelName);

    return res.json({
      success: true,
      analysis: result.data,
      dailyContext: {
        date: targetDate,
        targetDailyCalories: ctx.calorieAnalysis.targetDailyCalories,
        consumedTodayKcal,
        remainingBeforeMealKcal: remainingKcal,
        remainingAfterMealKcal:
          ctx.calorieAnalysis.targetDailyCalories - consumedTodayKcal - (result.data.totalCalories || 0),
      },
      modelName: result.modelName,
      fellBack: result.fellBack,
    });
  } catch (err: unknown) {
    const classified = err instanceof AIServiceError ? err : classifyGeminiError(err);
    return res.status(classified.status).json({
      error: classified.message,
      code: classified.code,
      retryable: classified.retryable,
    });
  }
});

// 3. AI Contextual Coach Chat (PostgreSQL history + SSE Streaming)
app.get('/api/ai/chat/:studentId', async (req, res) => {
  try {
    await ensureDbReady();
    const { studentId } = req.params;
    const result = await pool.query(
      `SELECT id, student_id, sender_role, author_role, content, model_name, created_at
       FROM ai_chat_messages
       WHERE student_id = $1
       ORDER BY created_at ASC
       LIMIT 50`,
      [studentId]
    );
    return res.json(
      result.rows.map((r) => ({
        id: r.id,
        studentId: r.student_id,
        senderRole: r.sender_role,
        authorRole: r.author_role,
        content: r.content,
        modelName: r.model_name || undefined,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
      }))
    );
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/ai/chat/:studentId', async (req, res) => {
  try {
    await ensureDbReady();
    const { studentId } = req.params;
    await pool.query('DELETE FROM ai_chat_messages WHERE student_id = $1', [studentId]);
    return res.json({ success: true });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.post('/api/ai/chat', async (req, res) => {
  const { studentId, message, authorRole } = req.body || {};
  if (!studentId || typeof studentId !== 'string') {
    return res.status(400).json({ error: 'Thiếu mã học viên (studentId).' });
  }
  const cleanMessage = typeof message === 'string' ? message.trim() : '';
  if (!cleanMessage || cleanMessage.length > 2000) {
    return res.status(400).json({
      error: 'Câu hỏi không được để trống và tối đa 2000 ký tự.',
    });
  }

  const safeAuthorRole =
    authorRole === 'admin' || authorRole === 'trainer' || authorRole === 'student'
      ? authorRole
      : 'trainer';

  try {
    const ctx = await loadStudentContextFromDb(studentId);
    if (!ctx) {
      return res.status(404).json({ error: 'Không tìm thấy hồ sơ học viên.' });
    }

    const actorKey = resolveActorKey(req);
    const rateCheck = await checkAndLogAiRateLimit(actorKey, 'chat');
    if (!rateCheck.allowed) {
      return res.status(429).json({
        error: 'Bạn đã đạt giới hạn lượt chat AI trong giờ. Vui lòng thử lại sau ít phút.',
      });
    }

    // Load last 12 messages BEFORE inserting the new turn
    const historyRes = await pool.query(
      `SELECT sender_role, content
       FROM ai_chat_messages
       WHERE student_id = $1
       ORDER BY created_at DESC
       LIMIT 12`,
      [studentId]
    );
    const recentHistory = historyRes.rows.reverse();

    const userMsgId = `chat-u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    await pool.query(
      `INSERT INTO ai_chat_messages (id, student_id, sender_role, author_role, content)
       VALUES ($1, $2, 'user', $3, $4)`,
      [userMsgId, studentId, safeAuthorRole, cleanMessage]
    );

    const recentMetricsSummary = ctx.metrics
      .slice(-5)
      .map(
        (m) =>
          `- ${m.date}: Cân ${m.weight}kg, Cơ ${m.muscleMass}kg, Mỡ dưới da ${m.subcutaneousFat}%, Nước ${m.bodyWater}%, Mỡ nội tạng Cấp ${m.visceralFat}, Tuổi SH ${m.biologicalAge}, BMR ${m.bmr}, Eo ${m.waist}cm`
      )
      .join('\n');

    const anomalySummary =
      ctx.anomalies.length > 0
        ? ctx.anomalies.map((a) => `- [${a.severity}] ${a.title}: ${a.message}`).join('\n')
        : 'Không có cảnh báo bất thường cấp bách.';

    const systemInstruction = `Bạn là Trợ lý AI Chuyên gia Dinh dưỡng & Huấn luyện Thể hình của FitTrack Pro.
NGƯỜI ĐANG HỎI: ${safeAuthorRole === 'student' ? `Chính học viên (${ctx.student.fullName})` : 'Huấn luyện viên / Admin đang quản lý học viên này'}.
HỒ SƠ HỌC VIÊN THỰC TẾ TỪ HỆ THỐNG:
- Họ tên: ${ctx.student.fullName} (${ctx.student.gender}, ${ctx.student.age} tuổi, cao ${ctx.student.height}m)
- Mục tiêu: ${ctx.student.healthGoal}
- Chỉ tiêu Calo: ${ctx.calorieAnalysis.targetDailyCalories} Kcal/ngày (${ctx.calorieAnalysis.label}) • Đạm ${ctx.calorieAnalysis.recommendedMacros.proteinGrams}g • Tinh bột ${ctx.calorieAnalysis.recommendedMacros.carbsGrams}g • Chất béo ${ctx.calorieAnalysis.recommendedMacros.fatGrams}g (TDEE: ${ctx.calorieAnalysis.tdee} Kcal)
- Lịch sử 5 lần cân đo gần nhất:
${recentMetricsSummary || '(Chưa có dữ liệu cân đo)'}
- Cảnh báo tự động hiện tại:
${anomalySummary}

NGUYÊN TẮC TRẢ LỜI:
1. Trả lời bằng tiếng Việt rõ ràng, súc tích, có con số định lượng cụ thể (gram, Kcal, phút, buổi/tuần) dựa đúng dữ liệu học viên ở trên.
2. Dùng **...** để in đậm các con số và đầu mục quan trọng; dùng gạch đầu dòng gọn gàng.
3. Không chẩn đoán bệnh y khoa thay bác sĩ; nếu có dấu hiệu bệnh lý nặng, khuyên đi khám chuyên khoa.
4. Nếu người hỏi là học viên, xưng hô thân thiện ("bạn"); nếu là HLV, tư vấn theo góc nhìn chuyên môn huấn luyện.`;

    const contents = [
      ...recentHistory.map((h) => ({
        role: h.sender_role === 'model' ? 'model' : 'user',
        parts: [{ text: h.content }],
      })),
      {
        role: 'user',
        parts: [{ text: cleanMessage }],
      },
    ];

    const streamResult = await generateStreamWithFallback({
      contents,
      config: {
        systemInstruction,
      },
    });

    // Begin SSE response
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write(
      `data: ${JSON.stringify({
        type: 'meta',
        userMessageId: userMsgId,
        modelName: streamResult.modelName,
        fellBack: streamResult.fellBack,
      })}\n\n`
    );

    let fullReply = '';
    try {
      for await (const chunk of streamResult.stream) {
        const chunkText = chunk.text || '';
        if (chunkText) {
          fullReply += chunkText;
          res.write(`data: ${JSON.stringify({ type: 'chunk', text: chunkText })}\n\n`);
        }
      }

      const modelMsgId = `chat-m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const finalText = fullReply.trim() || 'Xin lỗi, tôi chưa nhận được nội dung phản hồi. Vui lòng thử hỏi lại.';
      await pool.query(
        `INSERT INTO ai_chat_messages (id, student_id, sender_role, author_role, content, model_name)
         VALUES ($1, $2, 'model', $3, $4, $5)`,
        [modelMsgId, studentId, safeAuthorRole, finalText, streamResult.modelName]
      );

      await recordAiUsage(actorKey, 'chat', streamResult.modelName);

      res.write(
        `data: ${JSON.stringify({
          type: 'done',
          messageId: modelMsgId,
          modelName: streamResult.modelName,
          fellBack: streamResult.fellBack,
        })}\n\n`
      );
      res.end();
    } catch (streamErr) {
      const classified = classifyGeminiError(streamErr);
      res.write(`data: ${JSON.stringify({ type: 'error', error: classified.message })}\n\n`);
      res.end();
    }
  } catch (err: unknown) {
    const classified = err instanceof AIServiceError ? err : classifyGeminiError(err);
    if (!res.headersSent) {
      return res.status(classified.status).json({
        error: classified.message,
        code: classified.code,
        retryable: classified.retryable,
      });
    }
    res.write(`data: ${JSON.stringify({ type: 'error', error: classified.message })}\n\n`);
    res.end();
  }
});

// 4. AI Intervention Plan Generator (Vietnamese Meal Plan + 7-Day Workout Plan)
app.get('/api/ai/plans/:studentId', async (req, res) => {
  try {
    await ensureDbReady();
    const { studentId } = req.params;
    const result = await pool.query(
      `SELECT id, student_id, focus_type, calorie_target, plan_content, model_name, created_by_role, created_at
       FROM ai_plans
       WHERE student_id = $1
       ORDER BY created_at DESC
       LIMIT 10`,
      [studentId]
    );
    return res.json(
      result.rows.map((r) => ({
        id: r.id,
        studentId: r.student_id,
        focusType: r.focus_type,
        calorieTarget: r.calorie_target,
        planContent: r.plan_content,
        modelName: r.model_name || undefined,
        createdByRole: r.created_by_role || 'trainer',
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
      }))
    );
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/ai/plans/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const { id } = req.params;
    await pool.query('DELETE FROM ai_plans WHERE id = $1', [id]);
    return res.json({ success: true });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.post('/api/ai/generate-plan', async (req, res) => {
  try {
    const { studentId, focusType, notes, authorRole } = req.body || {};
    if (!studentId || typeof studentId !== 'string') {
      return res.status(400).json({ error: 'Thiếu mã học viên (studentId).' });
    }

    const allowedFocus = new Set(['plateau_break', 'visceral_fat', 'muscle_gain', 'balanced']);
    const safeFocus =
      typeof focusType === 'string' && allowedFocus.has(focusType) ? focusType : 'balanced';
    const cleanNotes = typeof notes === 'string' ? notes.trim().slice(0, 500) : '';
    const safeRole =
      authorRole === 'admin' || authorRole === 'trainer' || authorRole === 'student'
        ? authorRole
        : 'trainer';

    const ctx = await loadStudentContextFromDb(studentId);
    if (!ctx) {
      return res.status(404).json({ error: 'Không tìm thấy hồ sơ học viên.' });
    }

    const actorKey = resolveActorKey(req);
    const rateCheck = await checkAndLogAiRateLimit(actorKey, 'generate-plan');
    if (!rateCheck.allowed) {
      return res.status(429).json({
        error: 'Bạn đã đạt giới hạn lượt tạo phác đồ AI trong giờ. Vui lòng thử lại sau.',
      });
    }

    const focusLabels: Record<string, string> = {
      plateau_break: 'Phá chững cân (Plateau Break) — kiểm soát tinh bột tinh chế, giữ đạm cao & đa dạng thực phẩm',
      visceral_fat: 'Giảm mỡ nội tạng — cắt đường, đồ chiên rán, tăng rau xanh chất xơ & đạm nạc/cá béo tốt',
      muscle_gain: 'Tăng cơ giảm mỡ — ưu tiên đạm nạc cao mỗi bữa, tinh bột hấp thu chậm & chất béo tốt',
      balanced: 'Cân bằng bền vững — món ăn gia đình Việt Nam dễ nấu, bám sát hạn mức Calo hằng ngày',
    };

    const targetKcal = ctx.calorieAnalysis.targetDailyCalories;
    const targetP = ctx.calorieAnalysis.recommendedMacros.proteinGrams;
    const targetC = ctx.calorieAnalysis.recommendedMacros.carbsGrams;
    const targetF = ctx.calorieAnalysis.recommendedMacros.fatGrams;

    const userPrompt = `
HỌC VIÊN: ${ctx.student.fullName} (${ctx.student.gender}, ${ctx.student.age} tuổi, cao ${ctx.student.height}m).
Mục tiêu: "${ctx.student.healthGoal}".
Trọng tâm thực đơn 7 ngày: ${focusLabels[safeFocus]}.
Lưu ý dị ứng / sở thích ăn uống: ${cleanNotes || 'Không có'}.
Chỉ số gần nhất: ${ctx.latestMetric ? `Cân ${ctx.latestMetric.weight}kg, Cơ ${ctx.latestMetric.muscleMass}kg, Mỡ dưới da ${ctx.latestMetric.subcutaneousFat}%, Mỡ nội tạng Cấp ${ctx.latestMetric.visceralFat}, Nước ${ctx.latestMetric.bodyWater}%` : 'Chưa có'}.
Cảnh báo: ${ctx.anomalies.length > 0 ? ctx.anomalies.map((a) => a.title).join(', ') : 'Không có'}.

MỤC TIÊU DINH DƯỠNG MỖI NGÀY (BẮT BUỘC BÁM SÁT ±8%):
- Tổng Calo: ${targetKcal} Kcal/ngày
- Đạm (Protein): ${targetP}g | Tinh bột (Carbs): ${targetC}g | Chất béo (Fat): ${targetF}g

YÊU CẦU:
1. Lập THỰC ĐƠN 7 NGÀY (đủ 7 ngày: "Thứ 2", "Thứ 3", "Thứ 4", "Thứ 5", "Thứ 6", "Thứ 7", "Chủ Nhật"). KHÔNG tạo lịch tập luyện.
2. Mỗi ngày gồm đúng 4 bữa: "Sáng", "Trưa", "Phụ chiều", "Tối".
3. Mỗi bữa ghi "dishes" thật súc tích, rõ món Việt + định lượng gram/chén/quả (VD: "150g ức gà áp chảo + 1 chén cơm gạo lứt (120g) + 150g bông cải luộc"). Tránh lặp y hệt món giữa các ngày liên tiếp; dùng nguyên liệu phổ biến dễ mua ở Việt Nam (trứng, ức gà, thịt nạc heo, cá thu/cá hồi/cá basa, đậu phụ, khoai lang, cơm gạo lứt/cơm trắng vừa đủ, rau luộc, trái cây ít đường).
4. Tổng 4 bữa mỗi ngày phải sát mức ${targetKcal} Kcal và ~${targetP}g đạm.
5. Viết "strategySummary" ngắn gọn (2 câu) và "shoppingTips" gồm 3–4 mẹo đi chợ / chuẩn bị đồ ăn gọn nhẹ cho cả tuần.`;

    const result = await generateJsonWithFallback<any>({
      contents: userPrompt,
      config: {
        systemInstruction:
          'Bạn là Chuyên gia Dinh dưỡng Thể thao tại Việt Nam. Chỉ thiết kế thực đơn 7 ngày bằng món ăn Việt Nam thực tế, định lượng rõ ràng, Calo & Macro chính xác và súc tích để tối ưu tốc độ phản hồi.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            strategySummary: { type: Type.STRING },
            dailyMenus: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  dayLabel: { type: Type.STRING },
                  theme: { type: Type.STRING },
                  meals: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        mealTime: { type: Type.STRING },
                        dishes: { type: Type.STRING },
                        calories: { type: Type.INTEGER },
                        protein: { type: Type.INTEGER },
                        carbs: { type: Type.INTEGER },
                        fat: { type: Type.INTEGER },
                      },
                      required: ['mealTime', 'dishes', 'calories', 'protein', 'carbs', 'fat'],
                    },
                  },
                },
                required: ['dayLabel', 'theme', 'meals'],
              },
            },
            shoppingTips: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: ['title', 'strategySummary', 'dailyMenus', 'shoppingTips'],
        },
      },
      timeoutMs: 28000,
      validator: (parsed) =>
        Boolean(parsed && Array.isArray(parsed.dailyMenus) && parsed.dailyMenus.length >= 5),
    });

    const planId = `plan-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const rawData = result.data;

    // Server-side deterministic summation so daily Calo & Macro totals ALWAYS match the 4 meals exactly
    const normalizedDailyMenus = (rawData.dailyMenus || []).slice(0, 7).map((day: any, idx: number) => {
      const meals = Array.isArray(day.meals)
        ? day.meals.map((m: any) => ({
            mealTime: String(m.mealTime || ''),
            dishes: String(m.dishes || ''),
            calories: Math.max(0, Math.round(Number(m.calories) || 0)),
            protein: Math.max(0, Math.round(Number(m.protein) || 0)),
            carbs: Math.max(0, Math.round(Number(m.carbs) || 0)),
            fat: Math.max(0, Math.round(Number(m.fat) || 0)),
          }))
        : [];
      const totalCalories = meals.reduce((s: number, m: any) => s + m.calories, 0);
      const totalProtein = meals.reduce((s: number, m: any) => s + m.protein, 0);
      const totalCarbs = meals.reduce((s: number, m: any) => s + m.carbs, 0);
      const totalFat = meals.reduce((s: number, m: any) => s + m.fat, 0);

      const defaultLabels = ['Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7', 'Chủ Nhật'];
      return {
        dayLabel: String(day.dayLabel || defaultLabels[idx] || `Ngày ${idx + 1}`),
        theme: String(day.theme || 'Cân bằng dinh dưỡng'),
        totalCalories,
        totalProtein,
        totalCarbs,
        totalFat,
        meals,
      };
    });

    const planContent = {
      title: String(rawData.title || `Thực đơn 7 ngày (${targetKcal} Kcal/ngày)`),
      strategySummary: String(rawData.strategySummary || ''),
      targetDailyCalories: targetKcal,
      targetMacros: {
        protein: targetP,
        carbs: targetC,
        fat: targetF,
      },
      dailyMenus: normalizedDailyMenus,
      shoppingTips: Array.isArray(rawData.shoppingTips)
        ? rawData.shoppingTips.map((t: any) => String(t)).filter(Boolean)
        : [],
    };

    await pool.query(
      `INSERT INTO ai_plans (id, student_id, focus_type, calorie_target, plan_content, model_name, created_by_role)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [
        planId,
        studentId,
        safeFocus,
        targetKcal,
        JSON.stringify(planContent),
        result.modelName,
        safeRole,
      ]
    );

    await recordAiUsage(actorKey, 'generate-plan', result.modelName);

    return res.status(201).json({
      success: true,
      plan: {
        id: planId,
        studentId,
        focusType: safeFocus,
        calorieTarget: targetKcal,
        planContent,
        modelName: result.modelName,
        createdByRole: safeRole,
        createdAt: new Date().toISOString(),
      },
      modelName: result.modelName,
      fellBack: result.fellBack,
    });
  } catch (err: unknown) {
    const classified = err instanceof AIServiceError ? err : classifyGeminiError(err);
    return res.status(classified.status).json({
      error: classified.message,
      code: classified.code,
      retryable: classified.retryable,
    });
  }
});

// Meals API (Strictly Stored in PostgreSQL Database)
app.get('/api/meals', async (req, res) => {
  try {
    await ensureDbReady();
    const { studentId } = req.query;
    const query = studentId
      ? 'SELECT * FROM meal_logs WHERE student_id = $1 ORDER BY date DESC, logged_at DESC'
      : 'SELECT * FROM meal_logs ORDER BY date DESC, logged_at DESC';
    const params = studentId ? [studentId] : [];
    const result = await pool.query(query, params);
    return res.json(result.rows.map(mapMealRow));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.post('/api/meals', async (req, res) => {
  try {
    await ensureDbReady();
    const m = req.body;
    const mealId = m.id || `meal-${Date.now()}`;
    const loggedAt =
      m.loggedAt || new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    const compactMacros: Record<string, unknown> = {
      protein: Number(m.macros?.protein) || 0,
      carbs: Number(m.macros?.carbs) || 0,
      fat: Number(m.macros?.fat) || 0,
    };
    if (m.macros?.dayNumber !== undefined) compactMacros.dayNumber = Number(m.macros.dayNumber);
    if (m.macros?.morningStatus) compactMacros.morningStatus = String(m.macros.morningStatus);
    if (m.macros?.afternoonStatus) compactMacros.afternoonStatus = String(m.macros.afternoonStatus);
    if (m.macros?.attendanceStatus) compactMacros.attendanceStatus = String(m.macros.attendanceStatus);

    const newMeal = {
      id: mealId,
      studentId: m.studentId,
      date: m.date || new Date().toISOString().split('T')[0],
      mealType: m.mealType || 'Phiếu ăn 30 ngày',
      imageUrl: m.imageUrl || '',
      foodDescription: String(m.foodDescription || '').trim(),
      estimatedCalories: Number(m.estimatedCalories) || 0,
      macros: compactMacros as {
        protein: number;
        carbs: number;
        fat: number;
        dayNumber?: number;
        morningStatus?: string;
        afternoonStatus?: string;
        attendanceStatus?: string;
      },
      trainerReaction: m.trainerReaction,
      trainerComment: m.trainerComment,
      loggedAt,
    };

    await pool.query(
      `INSERT INTO meal_logs (id, student_id, date, meal_type, image_url, food_description, estimated_calories, macros, trainer_reaction, trainer_comment, logged_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         date = EXCLUDED.date,
         meal_type = EXCLUDED.meal_type,
         image_url = EXCLUDED.image_url,
         food_description = EXCLUDED.food_description,
         estimated_calories = EXCLUDED.estimated_calories,
         macros = EXCLUDED.macros,
         trainer_reaction = EXCLUDED.trainer_reaction,
         trainer_comment = EXCLUDED.trainer_comment,
         logged_at = EXCLUDED.logged_at`,
      [
        newMeal.id,
        newMeal.studentId,
        newMeal.date,
        newMeal.mealType,
        newMeal.imageUrl,
        newMeal.foodDescription,
        newMeal.estimatedCalories,
        JSON.stringify(compactMacros),
        m.trainerReaction || null,
        m.trainerComment || null,
        loggedAt,
      ]
    );

    return res.status(201).json(newMeal);
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/meals/student/:studentId', async (req, res) => {
  try {
    await ensureDbReady();
    const { studentId } = req.params;
    await pool.query('DELETE FROM meal_logs WHERE student_id = $1', [studentId]);
    return res.json({ success: true });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/meals/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const { id } = req.params;
    await pool.query('DELETE FROM meal_logs WHERE id = $1', [id]);
    return res.json({ success: true });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/meals/:id/feedback', async (req, res) => {
  try {
    await ensureDbReady();
    const { id } = req.params;
    const { reaction, comment } = req.body;
    await pool.query(
      `UPDATE meal_logs SET trainer_reaction = $1, trainer_comment = $2 WHERE id = $3`,
      [reaction, comment, id]
    );
    return res.json({ success: true, id, reaction, comment });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Workouts API (Strictly Stored in PostgreSQL Database)
app.get('/api/workouts', async (req, res) => {
  try {
    await ensureDbReady();
    const { studentId } = req.query;
    const query = studentId
      ? 'SELECT * FROM workout_logs WHERE student_id = $1 ORDER BY date DESC'
      : 'SELECT * FROM workout_logs ORDER BY date DESC';
    const params = studentId ? [studentId] : [];
    const result = await pool.query(query, params);
    return res.json(result.rows.map(mapWorkoutRow));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.post('/api/workouts', async (req, res) => {
  try {
    await ensureDbReady();
    const w = req.body;
    await pool.query(
      `INSERT INTO workout_logs (id, student_id, date, plan_title, duration_minutes, exercises, trainer_reaction, trainer_comment, logged_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        w.id,
        w.studentId,
        w.date,
        w.planTitle,
        w.durationMinutes,
        JSON.stringify(w.exercises || []),
        w.trainerReaction || null,
        w.trainerComment || null,
        w.loggedAt,
      ]
    );
    return res.status(201).json(w);
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/workouts/:id/feedback', async (req, res) => {
  try {
    await ensureDbReady();
    const { id } = req.params;
    const { reaction, comment } = req.body;
    await pool.query(
      `UPDATE workout_logs SET trainer_reaction = $1, trainer_comment = $2 WHERE id = $3`,
      [reaction, comment, id]
    );
    return res.json({ success: true, id, reaction, comment });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Physique Photos API (Strictly Stored in PostgreSQL Database)
app.get('/api/photos', async (req, res) => {
  try {
    await ensureDbReady();
    const { studentId } = req.query;
    const query = studentId
      ? 'SELECT * FROM physique_photos WHERE student_id = $1 ORDER BY date ASC'
      : 'SELECT * FROM physique_photos ORDER BY date ASC';
    const params = studentId ? [studentId] : [];
    const result = await pool.query(query, params);
    return res.json(result.rows.map(mapPhotoRow));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.post('/api/photos', async (req, res) => {
  try {
    await ensureDbReady();
    const p = req.body;
    await pool.query(
      `INSERT INTO physique_photos (id, student_id, date, image_url, photo_type, weight, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [p.id, p.studentId, p.date, p.imageUrl, p.photoType, p.weight, String(p.notes || '').trim()]
    );
    return res.status(201).json(p);
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Notifications API (Strictly Stored in PostgreSQL Database)
app.get('/api/notifications', async (req, res) => {
  try {
    await ensureDbReady();
    const result = await pool.query('SELECT * FROM smart_notifications ORDER BY created_at DESC');
    return res.json(result.rows.map(mapNotificationRow));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/notifications/:id/read', async (req, res) => {
  try {
    await ensureDbReady();
    const { id } = req.params;
    await pool.query('UPDATE smart_notifications SET read = true WHERE id = $1', [id]);
    return res.json({ success: true, id });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// =========================================================================
// TUITION, DEBT, REVENUE ALLOCATION & OPERATING COSTS API (PostgreSQL + RBAC)
// =========================================================================

interface TuitionActor {
  id: string;
  username: string;
  fullName: string;
  role: 'admin' | 'trainer' | 'student';
}

async function resolveTuitionActor(req: express.Request): Promise<TuitionActor | null> {
  const rawUsername = req.headers['x-auth-username'];
  const username = Array.isArray(rawUsername) ? rawUsername[0] : rawUsername;
  if (!username || !String(username).trim()) return null;

  const res = await pool.query(
    'SELECT id, username, full_name, role FROM users WHERE LOWER(username) = $1 LIMIT 1',
    [String(username).trim().toLowerCase()]
  );
  if (res.rows.length === 0) return null;
  const u = res.rows[0];
  return {
    id: u.id,
    username: u.username,
    fullName: u.full_name,
    role: u.role as 'admin' | 'trainer' | 'student',
  };
}

function mapRevenueEntityRow(r: any) {
  return {
    id: r.id,
    name: r.name,
    isActive: r.is_active !== false,
    sortOrder: Number(r.sort_order) || 0,
    createdAt: r.created_at ? new Date(r.created_at).toISOString().split('T')[0] : '',
  };
}

function mapHerbalifeProductRow(r: any) {
  return {
    id: r.id,
    name: r.name,
    unitLabel: r.unit_label || 'hộp',
    portionUnitLabel: r.portion_unit_label || r.unit_label || 'hộp',
    portionsPerUnit: Number(r.portions_per_unit) || 1,
    prices: r.prices && typeof r.prices === 'object' ? r.prices : {},
    isActive: r.is_active !== false,
    sortOrder: Number(r.sort_order) || 0,
    createdAt: r.created_at ? new Date(r.created_at).toISOString().split('T')[0] : '',
  };
}

function sanitizeBomItems(raw: unknown): Array<{ productId: string; quantity: number; buyerRole: 'trainer' | 'referrer' }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ productId: string; quantity: number; buyerRole: 'trainer' | 'referrer' }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const productId = String(obj.productId || '').trim();
    const quantity = Math.round(Math.max(0, Number(obj.quantity) || 0) * 100) / 100;
    const buyerRole = obj.buyerRole === 'referrer' ? 'referrer' : 'trainer';
    if (productId && quantity > 0) {
      out.push({ productId, quantity, buyerRole });
    }
  }
  return out;
}

function mapTuitionPackageRow(r: any) {
  return {
    id: r.id,
    name: r.name,
    monthlyPrice: Number(r.monthly_price) || 0,
    defaultDurationMonths: Number(r.default_duration_months) || 1,
    defaultSplits: r.default_splits && typeof r.default_splits === 'object' ? r.default_splits : {},
    bomItems: Array.isArray(r.bom_items) ? r.bom_items : [],
    isActive: r.is_active !== false,
    sortOrder: Number(r.sort_order) || 0,
    createdAt: r.created_at ? new Date(r.created_at).toISOString().split('T')[0] : '',
  };
}

function mapTuitionContractRow(r: any) {
  const trainerProductCost = Math.max(0, Number(r.trainer_product_cost) || 0);
  const referrerProductCost = Math.max(0, Number(r.referrer_product_cost) || 0);
  const legacyDiscPrice =
    r.discounted_price !== undefined && r.discounted_price !== null
      ? Math.max(0, Number(r.discounted_price) || 0)
      : 0;
  const totalProductCost =
    trainerProductCost + referrerProductCost > 0
      ? trainerProductCost + referrerProductCost
      : legacyDiscPrice;

  return {
    id: r.id,
    studentCode: r.student_code,
    studentId: r.student_id || null,
    studentName: r.student_name,
    phone: r.phone || '',
    referrerName: r.referrer_name || '',
    trainerId: r.trainer_id || null,
    trainerName: r.resolved_trainer_name || r.trainer_name || '',
    packageId: r.package_id || null,
    packageName: r.package_name,
    startDate: r.start_date ? new Date(r.start_date).toISOString().split('T')[0] : '',
    unitPrice: Number(r.unit_price) || 0,
    durationMonths: Number(r.duration_months) || 1,
    totalAmount: Number(r.total_amount) || 0,
    discountPercent: Number(r.discount_percent) || 0,
    discountedPrice: totalProductCost,
    trainerDiscountTier: Number.isFinite(Number(r.trainer_discount_tier))
      ? Number(r.trainer_discount_tier)
      : Number(r.discount_percent) || 50,
    referrerDiscountTier: Number.isFinite(Number(r.referrer_discount_tier))
      ? Number(r.referrer_discount_tier)
      : 50,
    trainerProductCost,
    referrerProductCost,
    paidAmount: Number(r.paid_amount) || 0,
    allocations: r.allocations && typeof r.allocations === 'object' ? r.allocations : { trainer: 0, referrer: 0 },
    isManualAllocation: Boolean(r.is_manual_allocation),
    allocationBasis:
      r.allocation_basis === 'paid'
        ? 'paid'
        : r.allocation_basis === 'total'
        ? 'total'
        : 'margin',
    notes: r.notes || '',
    createdAt: r.created_at ? new Date(r.created_at).toISOString().split('T')[0] : '',
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString().split('T')[0] : '',
  };
}

function mapOperatingCostRow(r: any) {
  return {
    id: r.id,
    costDate: r.cost_date ? new Date(r.cost_date).toISOString().split('T')[0] : '',
    category: r.category,
    title: r.title,
    amount: Number(r.amount) || 0,
    notes: r.notes || '',
    createdBy: r.created_by || '',
    createdAt: r.created_at ? new Date(r.created_at).toISOString().split('T')[0] : '',
  };
}

function sanitizeNumericRecord(obj: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const n = Number(v);
    if (k && Number.isFinite(n)) {
      out[k] = Math.round(n * 100) / 100;
    }
  }
  return out;
}

function normalizeServerDiscountTier(raw: unknown, fallback = 50): number {
  const n = Number(raw);
  if (n === 37) return 35;
  return [0, 25, 35, 42, 50].includes(n) ? n : fallback;
}

// Bootstrap all tuition data scoped by authenticated role (Admin vs Trainer)
app.get('/api/tuition/bootstrap', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor) {
      return res.status(401).json({ error: 'Vui lòng đăng nhập để truy cập dữ liệu học phí.' });
    }
    if (actor.role !== 'admin' && actor.role !== 'trainer') {
      return res.status(403).json({ error: 'Tài khoản không có quyền truy cập phân hệ học phí.' });
    }

    const [entitiesRes, productsRes, packagesRes] = await Promise.all([
      pool.query('SELECT * FROM revenue_entities ORDER BY sort_order ASC, created_at ASC'),
      pool.query('SELECT * FROM herbalife_products ORDER BY sort_order ASC, created_at ASC'),
      pool.query('SELECT * FROM tuition_packages ORDER BY sort_order ASC, created_at ASC'),
    ]);

    let contractsRes;
    if (actor.role === 'admin') {
      contractsRes = await pool.query(
        `SELECT tc.*, COALESCE(NULLIF(TRIM(tr.full_name), ''), tc.trainer_name) AS resolved_trainer_name
         FROM tuition_contracts tc
         LEFT JOIN users tr ON tr.id = tc.trainer_id
         ORDER BY tc.start_date DESC, tc.created_at DESC`
      );
    } else {
      contractsRes = await pool.query(
        `SELECT tc.*, COALESCE(NULLIF(TRIM(tr.full_name), ''), tc.trainer_name) AS resolved_trainer_name
         FROM tuition_contracts tc
         LEFT JOIN students s ON s.id = tc.student_id
         LEFT JOIN users tr ON tr.id = tc.trainer_id
         WHERE tc.trainer_id = $1
            OR s.trainer_id = $1
            OR LOWER(TRIM(COALESCE(tc.trainer_name, ''))) = LOWER(TRIM($2))
         ORDER BY tc.start_date DESC, tc.created_at DESC`,
        [actor.id, actor.fullName]
      );
    }

    let operatingCosts: ReturnType<typeof mapOperatingCostRow>[] = [];
    if (actor.role === 'admin') {
      const costsRes = await pool.query(
        'SELECT * FROM operating_costs ORDER BY cost_date DESC, created_at DESC'
      );
      operatingCosts = costsRes.rows.map(mapOperatingCostRow);
    }

    return res.json({
      entities: entitiesRes.rows.map(mapRevenueEntityRow),
      products: productsRes.rows.map(mapHerbalifeProductRow),
      packages: packagesRes.rows.map(mapTuitionPackageRow),
      contracts: contractsRes.rows.map(mapTuitionContractRow),
      operatingCosts,
    });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Create Tuition Contract (Admin or Trainer for their own students)
app.post('/api/tuition/contracts', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || (actor.role !== 'admin' && actor.role !== 'trainer')) {
      return res.status(403).json({ error: 'Bạn không có quyền thêm hợp đồng học phí.' });
    }

    const body = req.body || {};
    const studentName = String(body.studentName || '').trim();
    const packageName = String(body.packageName || '').trim();
    const startDate = String(body.startDate || new Date().toISOString().split('T')[0]).trim();
    const studentCode = String(body.studentCode || '').trim() || `HV-${Date.now().toString().slice(-4)}`;

    if (!studentName || !packageName) {
      return res.status(400).json({ error: 'Vui lòng nhập đầy đủ Tên học viên và Gói tập.' });
    }

    let studentId: string | null = body.studentId ? String(body.studentId).trim() : null;
    let trainerId: string | null = body.trainerId ? String(body.trainerId).trim() : null;
    let trainerName = String(body.trainerName || '').trim();

    if (actor.role === 'trainer') {
      if (studentId) {
        const stuRes = await pool.query('SELECT trainer_id FROM students WHERE id = $1', [studentId]);
        if (stuRes.rows.length > 0 && stuRes.rows[0].trainer_id && stuRes.rows[0].trainer_id !== actor.id) {
          return res
            .status(403)
            .json({ error: 'Bạn chỉ được tạo hợp đồng cho học viên thuộc quyền phụ trách của mình.' });
        }
      }
      trainerId = actor.id;
      trainerName = actor.fullName;
    } else if (trainerId && !trainerName) {
      const trRes = await pool.query('SELECT full_name FROM users WHERE id = $1', [trainerId]);
      if (trRes.rows.length > 0) trainerName = trRes.rows[0].full_name;
    }

    const unitPrice = Math.max(0, Math.round(Number(body.unitPrice) || 0));
    const durationMonths = Math.max(0.5, Number(body.durationMonths) || 1);
    const totalAmount = Math.max(0, Math.round(unitPrice * durationMonths));
    const trainerDiscountTier = normalizeServerDiscountTier(
      body.trainerDiscountTier ?? body.discountPercent,
      50
    );
    const referrerDiscountTier = normalizeServerDiscountTier(body.referrerDiscountTier, 50);
    const trainerProductCost = Math.max(0, Math.round(Number(body.trainerProductCost) || 0));
    const referrerProductCost = Math.max(0, Math.round(Number(body.referrerProductCost) || 0));
    const totalProductCost =
      trainerProductCost + referrerProductCost > 0
        ? trainerProductCost + referrerProductCost
        : Math.max(0, Math.round(Number(body.discountedPrice) || 0));
    const paidAmount = Math.max(0, Math.round(Number(body.paidAmount) || 0));
    const allocations = sanitizeNumericRecord(body.allocations);
    const isManualAllocation = Boolean(body.isManualAllocation);
    const allocationBasis =
      body.allocationBasis === 'paid'
        ? 'paid'
        : body.allocationBasis === 'total'
        ? 'total'
        : 'margin';
    const id = body.id ? String(body.id).trim() : `tc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const insertRes = await pool.query(
      `INSERT INTO tuition_contracts (
        id, student_code, student_id, student_name, phone, referrer_name,
        trainer_id, trainer_name, package_id, package_name, start_date,
        unit_price, duration_months, total_amount, discount_percent, discounted_price,
        trainer_discount_tier, referrer_discount_tier, trainer_product_cost, referrer_product_cost,
        paid_amount, allocations, is_manual_allocation, allocation_basis, notes
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10, $11,
        $12, $13, $14, $15, $16,
        $17, $18, $19, $20,
        $21, $22::jsonb, $23, $24, $25
      ) RETURNING *`,
      [
        id,
        studentCode,
        studentId,
        studentName,
        String(body.phone || '').trim(),
        String(body.referrerName || '').trim(),
        trainerId,
        trainerName,
        body.packageId ? String(body.packageId).trim() : null,
        packageName,
        startDate,
        unitPrice,
        durationMonths,
        totalAmount,
        trainerDiscountTier,
        totalProductCost,
        trainerDiscountTier,
        referrerDiscountTier,
        trainerProductCost,
        referrerProductCost,
        paidAmount,
        JSON.stringify(allocations),
        isManualAllocation,
        allocationBasis,
        String(body.notes || '').trim(),
      ]
    );

    if (studentId && startDate) {
      await pool.query('UPDATE students SET join_date = $1 WHERE id = $2', [startDate, studentId]);
    }

    return res.status(201).json(mapTuitionContractRow(insertRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Update Tuition Contract
app.put('/api/tuition/contracts/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || (actor.role !== 'admin' && actor.role !== 'trainer')) {
      return res.status(403).json({ error: 'Bạn không có quyền chỉnh sửa hợp đồng học phí.' });
    }

    const { id } = req.params;
    const existingRes = await pool.query('SELECT * FROM tuition_contracts WHERE id = $1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy hợp đồng học phí.' });
    }
    const existing = existingRes.rows[0];

    if (actor.role === 'trainer') {
      const ownsDirectly =
        existing.trainer_id === actor.id ||
        String(existing.trainer_name || '').trim().toLowerCase() === actor.fullName.trim().toLowerCase();
      let ownsStudent = false;
      if (!ownsDirectly && existing.student_id) {
        const sRes = await pool.query('SELECT trainer_id FROM students WHERE id = $1', [existing.student_id]);
        ownsStudent = sRes.rows[0]?.trainer_id === actor.id;
      }
      if (!ownsDirectly && !ownsStudent) {
        return res.status(403).json({ error: 'Bạn không có quyền sửa hợp đồng của HLV khác.' });
      }
    }

    const body = req.body || {};
    const studentName = String(body.studentName || existing.student_name).trim();
    const packageName = String(body.packageName || existing.package_name).trim();
    const studentCode = String(body.studentCode || existing.student_code).trim();
    const startDate = String(
      body.startDate || (existing.start_date ? new Date(existing.start_date).toISOString().split('T')[0] : '')
    ).trim();

    let trainerId: string | null =
      actor.role === 'trainer'
        ? actor.id
        : body.trainerId !== undefined
        ? body.trainerId || null
        : existing.trainer_id;
    let trainerName =
      actor.role === 'trainer'
        ? actor.fullName
        : body.trainerName !== undefined
        ? String(body.trainerName || '').trim()
        : existing.trainer_name;

    if (actor.role === 'admin' && trainerId && !trainerName) {
      const trRes = await pool.query('SELECT full_name FROM users WHERE id = $1', [trainerId]);
      if (trRes.rows.length > 0) trainerName = trRes.rows[0].full_name;
    }

    const unitPrice = Math.max(0, Math.round(Number(body.unitPrice ?? existing.unit_price) || 0));
    const durationMonths = Math.max(0.5, Number(body.durationMonths ?? existing.duration_months) || 1);
    const totalAmount = Math.max(0, Math.round(unitPrice * durationMonths));
    const trainerDiscountTier = normalizeServerDiscountTier(
      body.trainerDiscountTier ?? body.discountPercent ?? existing.trainer_discount_tier,
      50
    );
    const referrerDiscountTier = normalizeServerDiscountTier(
      body.referrerDiscountTier ?? existing.referrer_discount_tier,
      50
    );
    const trainerProductCost = Math.max(
      0,
      Math.round(Number(body.trainerProductCost ?? existing.trainer_product_cost) || 0)
    );
    const referrerProductCost = Math.max(
      0,
      Math.round(Number(body.referrerProductCost ?? existing.referrer_product_cost) || 0)
    );
    const totalProductCost =
      trainerProductCost + referrerProductCost > 0
        ? trainerProductCost + referrerProductCost
        : Math.max(0, Math.round(Number(body.discountedPrice ?? existing.discounted_price) || 0));
    const paidAmount = Math.max(0, Math.round(Number(body.paidAmount ?? existing.paid_amount) || 0));
    const allocations =
      body.allocations !== undefined ? sanitizeNumericRecord(body.allocations) : existing.allocations || {};
    const isManualAllocation =
      body.isManualAllocation !== undefined
        ? Boolean(body.isManualAllocation)
        : Boolean(existing.is_manual_allocation);
    const allocationBasis =
      body.allocationBasis !== undefined
        ? body.allocationBasis === 'paid'
          ? 'paid'
          : body.allocationBasis === 'total'
          ? 'total'
          : 'margin'
        : existing.allocation_basis || 'margin';

    const updateRes = await pool.query(
      `UPDATE tuition_contracts
       SET student_code = $1,
           student_id = $2,
           student_name = $3,
           phone = $4,
           referrer_name = $5,
           trainer_id = $6,
           trainer_name = $7,
           package_id = $8,
           package_name = $9,
           start_date = $10,
           unit_price = $11,
           duration_months = $12,
           total_amount = $13,
           discount_percent = $14,
           discounted_price = $15,
           trainer_discount_tier = $16,
           referrer_discount_tier = $17,
           trainer_product_cost = $18,
           referrer_product_cost = $19,
           paid_amount = $20,
           allocations = $21::jsonb,
           is_manual_allocation = $22,
           allocation_basis = $23,
           notes = $24,
           updated_at = NOW()
       WHERE id = $25
       RETURNING *`,
      [
        studentCode,
        body.studentId !== undefined ? body.studentId || null : existing.student_id,
        studentName,
        String(body.phone ?? existing.phone ?? '').trim(),
        String(body.referrerName ?? existing.referrer_name ?? '').trim(),
        trainerId,
        trainerName,
        body.packageId !== undefined ? body.packageId || null : existing.package_id,
        packageName,
        startDate,
        unitPrice,
        durationMonths,
        totalAmount,
        trainerDiscountTier,
        totalProductCost,
        trainerDiscountTier,
        referrerDiscountTier,
        trainerProductCost,
        referrerProductCost,
        paidAmount,
        JSON.stringify(allocations),
        isManualAllocation,
        allocationBasis,
        String(body.notes ?? existing.notes ?? '').trim(),
        id,
      ]
    );

    const resolvedStudentId =
      body.studentId !== undefined ? body.studentId || null : existing.student_id;
    if (resolvedStudentId && startDate) {
      await pool.query('UPDATE students SET join_date = $1 WHERE id = $2', [
        startDate,
        resolvedStudentId,
      ]);
    }

    return res.json(mapTuitionContractRow(updateRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Record quick installment payment on a contract
app.post('/api/tuition/contracts/:id/payment', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || (actor.role !== 'admin' && actor.role !== 'trainer')) {
      return res.status(403).json({ error: 'Bạn không có quyền ghi nhận thanh toán.' });
    }

    const { id } = req.params;
    const existingRes = await pool.query('SELECT * FROM tuition_contracts WHERE id = $1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy hợp đồng học phí.' });
    }
    const existing = existingRes.rows[0];

    if (actor.role === 'trainer') {
      const ownsDirectly =
        existing.trainer_id === actor.id ||
        String(existing.trainer_name || '').trim().toLowerCase() === actor.fullName.trim().toLowerCase();
      let ownsStudent = false;
      if (!ownsDirectly && existing.student_id) {
        const sRes = await pool.query('SELECT trainer_id FROM students WHERE id = $1', [existing.student_id]);
        ownsStudent = sRes.rows[0]?.trainer_id === actor.id;
      }
      if (!ownsDirectly && !ownsStudent) {
        return res.status(403).json({ error: 'Bạn không có quyền cập nhật thanh toán cho học viên của HLV khác.' });
      }
    }

    const addAmount = Math.max(0, Math.round(Number(req.body?.amount) || 0));
    if (addAmount <= 0) {
      return res.status(400).json({ error: 'Số tiền thanh toán thêm phải lớn hơn 0.' });
    }

    const newPaidAmount = Math.round(Number(existing.paid_amount) || 0) + addAmount;
    const extraNote = String(req.body?.note || '').trim();
    const dateStamp = new Date().toISOString().split('T')[0];
    const combinedNotes = extraNote
      ? [existing.notes, `[${dateStamp} +${addAmount.toLocaleString('vi-VN')}đ: ${extraNote}]`]
          .filter(Boolean)
          .join(' ')
      : existing.notes || '';

    const updateRes = await pool.query(
      `UPDATE tuition_contracts
       SET paid_amount = $1, notes = $2, updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [newPaidAmount, combinedNotes, id]
    );

    return res.json(mapTuitionContractRow(updateRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Delete Tuition Contract
app.delete('/api/tuition/contracts/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || (actor.role !== 'admin' && actor.role !== 'trainer')) {
      return res.status(403).json({ error: 'Bạn không có quyền xóa hợp đồng học phí.' });
    }

    const { id } = req.params;
    const existingRes = await pool.query('SELECT * FROM tuition_contracts WHERE id = $1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy hợp đồng học phí.' });
    }
    const existing = existingRes.rows[0];

    if (actor.role === 'trainer') {
      const ownsDirectly =
        existing.trainer_id === actor.id ||
        String(existing.trainer_name || '').trim().toLowerCase() === actor.fullName.trim().toLowerCase();
      if (!ownsDirectly) {
        return res.status(403).json({ error: 'Bạn chỉ được xóa hợp đồng thuộc quyền phụ trách của mình.' });
      }
    }

    await pool.query('DELETE FROM tuition_contracts WHERE id = $1', [id]);
    return res.json({ success: true, id });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Admin-only: Herbalife Products Price Catalog CRUD
app.post('/api/tuition/products', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền quản lý bảng giá sản phẩm.' });
    }

    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên sản phẩm.' });

    const unitLabel = String(req.body?.unitLabel || 'hộp').trim() || 'hộp';
    const portionUnitLabel = String(req.body?.portionUnitLabel || unitLabel).trim() || unitLabel;
    const portionsPerUnit = Math.max(0.1, Number(req.body?.portionsPerUnit) || 1);
    const prices = sanitizeNumericRecord(req.body?.prices);
    const orderRes = await pool.query('SELECT COALESCE(MAX(sort_order), 0)::int AS max_order FROM herbalife_products');
    const sortOrder = (orderRes.rows[0]?.max_order || 0) + 1;
    const id = `prod-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;

    const insertRes = await pool.query(
      `INSERT INTO herbalife_products (id, name, unit_label, portion_unit_label, portions_per_unit, prices, is_active, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, TRUE, $7)
       RETURNING *`,
      [id, name, unitLabel, portionUnitLabel, portionsPerUnit, JSON.stringify(prices), sortOrder]
    );
    return res.status(201).json(mapHerbalifeProductRow(insertRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/tuition/products/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền cập nhật bảng giá sản phẩm.' });
    }

    const { id } = req.params;
    const existingRes = await pool.query('SELECT * FROM herbalife_products WHERE id = $1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy sản phẩm.' });
    }
    const existing = existingRes.rows[0];

    const name = String(req.body?.name ?? existing.name).trim();
    const unitLabel = String(req.body?.unitLabel ?? existing.unit_label ?? 'hộp').trim();
    const portionUnitLabel = String(req.body?.portionUnitLabel ?? existing.portion_unit_label ?? unitLabel).trim();
    const portionsPerUnit = Math.max(0.1, Number(req.body?.portionsPerUnit ?? existing.portions_per_unit) || 1);
    const prices =
      req.body?.prices !== undefined
        ? sanitizeNumericRecord(req.body.prices)
        : existing.prices || {};
    const isActive = req.body?.isActive !== undefined ? Boolean(req.body.isActive) : existing.is_active;

    const updateRes = await pool.query(
      `UPDATE herbalife_products
       SET name = $1, unit_label = $2, portion_unit_label = $3, portions_per_unit = $4, prices = $5::jsonb, is_active = $6
       WHERE id = $7
       RETURNING *`,
      [name, unitLabel, portionUnitLabel, portionsPerUnit, JSON.stringify(prices), isActive, id]
    );
    return res.json(mapHerbalifeProductRow(updateRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/tuition/products/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền xóa sản phẩm.' });
    }

    const { id } = req.params;
    await pool.query('DELETE FROM herbalife_products WHERE id = $1', [id]);
    return res.json({ success: true, id });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Read-only catalog of Tuition Packages & Herbalife Products (for Student registration & Tuition forms)
app.get('/api/tuition/packages', async (req, res) => {
  try {
    await ensureDbReady();
    const [packagesRes, productsRes] = await Promise.all([
      pool.query('SELECT * FROM tuition_packages ORDER BY sort_order ASC, created_at ASC'),
      pool.query('SELECT * FROM herbalife_products ORDER BY sort_order ASC, created_at ASC'),
    ]);
    return res.json({
      packages: packagesRes.rows.map(mapTuitionPackageRow),
      products: productsRes.rows.map(mapHerbalifeProductRow),
    });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Admin-only: Tuition Packages CRUD
app.post('/api/tuition/packages', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền cấu hình gói tập.' });
    }

    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên gói tập.' });

    const monthlyPrice = Math.max(0, Math.round(Number(req.body?.monthlyPrice) || 0));
    const defaultDurationMonths = Math.max(0.5, Number(req.body?.defaultDurationMonths) || 1);
    const defaultSplits = sanitizeNumericRecord(req.body?.defaultSplits);
    const bomItems = sanitizeBomItems(req.body?.bomItems);
    const orderRes = await pool.query('SELECT COALESCE(MAX(sort_order), 0)::int AS max_order FROM tuition_packages');
    const sortOrder = (orderRes.rows[0]?.max_order || 0) + 1;
    const id = `pkg-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;

    const insertRes = await pool.query(
      `INSERT INTO tuition_packages (id, name, monthly_price, default_duration_months, default_splits, bom_items, is_active, sort_order)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, TRUE, $7)
       RETURNING *`,
      [id, name, monthlyPrice, defaultDurationMonths, JSON.stringify(defaultSplits), JSON.stringify(bomItems), sortOrder]
    );
    return res.status(201).json(mapTuitionPackageRow(insertRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/tuition/packages/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền cập nhật gói tập.' });
    }

    const { id } = req.params;
    const existingRes = await pool.query('SELECT * FROM tuition_packages WHERE id = $1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy gói tập.' });
    }
    const existing = existingRes.rows[0];

    const name = String(req.body?.name ?? existing.name).trim();
    const monthlyPrice = Math.max(0, Math.round(Number(req.body?.monthlyPrice ?? existing.monthly_price) || 0));
    const defaultDurationMonths = Math.max(
      0.5,
      Number(req.body?.defaultDurationMonths ?? existing.default_duration_months) || 1
    );
    const defaultSplits =
      req.body?.defaultSplits !== undefined
        ? sanitizeNumericRecord(req.body.defaultSplits)
        : existing.default_splits || {};
    const bomItems =
      req.body?.bomItems !== undefined
        ? sanitizeBomItems(req.body.bomItems)
        : Array.isArray(existing.bom_items)
        ? existing.bom_items
        : [];
    const isActive = req.body?.isActive !== undefined ? Boolean(req.body.isActive) : existing.is_active;

    const updateRes = await pool.query(
      `UPDATE tuition_packages
       SET name = $1, monthly_price = $2, default_duration_months = $3, default_splits = $4::jsonb, bom_items = $5::jsonb, is_active = $6
       WHERE id = $7
       RETURNING *`,
      [name, monthlyPrice, defaultDurationMonths, JSON.stringify(defaultSplits), JSON.stringify(bomItems), isActive, id]
    );
    return res.json(mapTuitionPackageRow(updateRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/tuition/packages/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền xóa gói tập.' });
    }

    const { id } = req.params;
    await pool.query('DELETE FROM tuition_packages WHERE id = $1', [id]);
    return res.json({ success: true, id });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Admin-only: Revenue Allocation Entities CRUD
app.post('/api/tuition/entities', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền quản lý đối tượng phân bổ.' });
    }

    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên đối tượng hệ thống.' });

    const orderRes = await pool.query('SELECT COALESCE(MAX(sort_order), 0)::int AS max_order FROM revenue_entities');
    const sortOrder = (orderRes.rows[0]?.max_order || 0) + 1;
    const id = `ent-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;

    const insertRes = await pool.query(
      `INSERT INTO revenue_entities (id, name, is_active, sort_order)
       VALUES ($1, $2, TRUE, $3)
       RETURNING *`,
      [id, name, sortOrder]
    );
    return res.status(201).json(mapRevenueEntityRow(insertRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/tuition/entities/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền sửa đối tượng phân bổ.' });
    }

    const { id } = req.params;
    const existingRes = await pool.query('SELECT * FROM revenue_entities WHERE id = $1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy đối tượng phân bổ.' });
    }
    const existing = existingRes.rows[0];

    const name = String(req.body?.name ?? existing.name).trim();
    const isActive = req.body?.isActive !== undefined ? Boolean(req.body.isActive) : existing.is_active;

    const updateRes = await pool.query(
      `UPDATE revenue_entities SET name = $1, is_active = $2 WHERE id = $3 RETURNING *`,
      [name, isActive, id]
    );
    return res.json(mapRevenueEntityRow(updateRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/tuition/entities/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền xóa đối tượng phân bổ.' });
    }

    const { id } = req.params;
    await pool.query('DELETE FROM revenue_entities WHERE id = $1', [id]);
    return res.json({ success: true, id });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Admin-only: Operating Costs Ledger CRUD
app.post('/api/tuition/costs', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền ghi nhận chi phí vận hành.' });
    }

    const title = String(req.body?.title || '').trim();
    const category = String(req.body?.category || 'Chi phí khác').trim();
    const costDate = String(req.body?.costDate || new Date().toISOString().split('T')[0]).trim();
    const amount = Math.max(0, Math.round(Number(req.body?.amount) || 0));
    const notes = String(req.body?.notes || '').trim();

    if (!title || amount <= 0) {
      return res.status(400).json({ error: 'Vui lòng nhập nội dung chi và số tiền lớn hơn 0.' });
    }

    const id = `cost-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const insertRes = await pool.query(
      `INSERT INTO operating_costs (id, cost_date, category, title, amount, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [id, costDate, category, title, amount, notes, actor.username]
    );
    return res.status(201).json(mapOperatingCostRow(insertRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.put('/api/tuition/costs/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền cập nhật chi phí vận hành.' });
    }

    const { id } = req.params;
    const existingRes = await pool.query('SELECT * FROM operating_costs WHERE id = $1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy khoản chi phí.' });
    }
    const existing = existingRes.rows[0];

    const title = String(req.body?.title ?? existing.title).trim();
    const category = String(req.body?.category ?? existing.category).trim();
    const costDate = String(
      req.body?.costDate || (existing.cost_date ? new Date(existing.cost_date).toISOString().split('T')[0] : '')
    ).trim();
    const amount = Math.max(0, Math.round(Number(req.body?.amount ?? existing.amount) || 0));
    const notes = String(req.body?.notes ?? existing.notes ?? '').trim();

    const updateRes = await pool.query(
      `UPDATE operating_costs
       SET cost_date = $1, category = $2, title = $3, amount = $4, notes = $5
       WHERE id = $6
       RETURNING *`,
      [costDate, category, title, amount, notes, id]
    );
    return res.json(mapOperatingCostRow(updateRes.rows[0]));
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

app.delete('/api/tuition/costs/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const actor = await resolveTuitionActor(req);
    if (!actor || actor.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Admin mới có quyền xóa chi phí vận hành.' });
    }

    const { id } = req.params;
    await pool.query('DELETE FROM operating_costs WHERE id = $1', [id]);
    return res.json({ success: true, id });
  } catch (err: unknown) {
    return handleDbRouteError(res, err);
  }
});

// Start Express server and attach Vite middleware
async function startServer() {
  await initDatabase();

  const candidatePaths = [
    path.resolve(__dirname, 'dist'),
    path.resolve(process.cwd(), 'dist'),
    path.resolve(__dirname),
  ];
  const distDir = candidatePaths.find((p) => fs.existsSync(path.resolve(p, 'index.html')));

  if (process.env.NODE_ENV === 'production') {
    if (distDir) {
      console.log(`📦 Serving static production build from: ${distDir}`);
      app.use(express.static(distDir));
      app.get('*', (req, res) => {
        res.sendFile(path.resolve(distDir, 'index.html'));
      });
    } else {
      console.warn('⚠️ No dist/index.html found for production mode.');
    }
  } else {
    try {
      const vitePkg = 'vite';
      const { createServer: createViteServer } = await import(/* @vite-ignore */ vitePkg);
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
      console.log('⚡ Vite HMR dev middleware enabled (auto live-reload)');
    } catch (err) {
      console.warn('Vite dev middleware could not be loaded, falling back to static:', err);
      if (distDir) {
        app.use(express.static(distDir));
        app.get('*', (req, res) => {
          res.sendFile(path.resolve(distDir, 'index.html'));
        });
      }
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 FitTrack Pro server running on http://localhost:${PORT}`);
  });
}

if (!process.env.VERCEL) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
  });
}

export { app };
export default app;
