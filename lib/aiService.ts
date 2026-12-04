/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'crypto';
import { GoogleGenAI, GenerateContentParameters, ThinkingLevel } from '@google/genai';

/**
 * Dual-model fallback configuration (Server-side only).
 * Primary:  gemini-4-hydrogen (Gemini 4 Flash/Hydrogen — balanced intelligence & multimodal)
 * Fallback: gemini-3.1-flash-lite (Gemini 3.1 Flash Lite — ultra-fast, high-throughput free tier)
 */
const DEPRECATED_MODELS = new Set([
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-pro',
  'gemini-2.0-flash',
  'gemini-2.0-pro',
  'gemini-2.0-flash-thinking',
]);

function resolveSafeModel(envValue: string | undefined, fallback: string): string {
  const trimmed = envValue?.trim();
  if (!trimmed || DEPRECATED_MODELS.has(trimmed)) {
    return fallback;
  }
  return trimmed;
}

export const PRIMARY_AI_MODEL = resolveSafeModel(
  process.env.GEMINI_PRIMARY_MODEL,
  'gemini-4-hydrogen'
);

export const FALLBACK_AI_MODEL = resolveSafeModel(
  process.env.GEMINI_FALLBACK_MODEL,
  'gemini-3.1-flash-lite'
);

export const AI_MODEL_CHAIN: string[] = Array.from(
  new Set([PRIMARY_AI_MODEL, FALLBACK_AI_MODEL])
);

export interface AIServiceErrorInfo {
  code: 'MISSING_API_KEY' | 'INVALID_API_KEY' | 'RATE_LIMITED' | 'OVERLOADED' | 'TIMEOUT' | 'MODEL_ERROR';
  status: number;
  message: string;
  retryable: boolean;
}

export class AIServiceError extends Error {
  code: AIServiceErrorInfo['code'];
  status: number;
  retryable: boolean;

  constructor(info: AIServiceErrorInfo) {
    super(info.message);
    this.name = 'AIServiceError';
    this.code = info.code;
    this.status = info.status;
    this.retryable = info.retryable;
  }
}

export function getGeminiApiKey(): string | null {
  const raw = process.env.GEMINI_API_KEY?.trim().replace(/^["']+|["']+$/g, '').trim();
  if (!raw || raw === 'MY_GEMINI_API_KEY' || raw === 'YOUR_GEMINI_API_KEY') {
    return null;
  }
  return raw;
}

function createGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new AIServiceError({
      code: 'MISSING_API_KEY',
      status: 503,
      message:
        'Chưa cấu hình GEMINI_API_KEY trên máy chủ. Vui lòng thiết lập khóa API trong phần Settings > Secrets hoặc biến môi trường.',
      retryable: false,
    });
  }

  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function classifyGeminiError(err: unknown): AIServiceError {
  if (err instanceof AIServiceError) return err;

  const rawMsg = err instanceof Error ? err.message : String(err);
  const lower = rawMsg.toLowerCase();
  const statusProp =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN;

  if (
    statusProp === 401 ||
    statusProp === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied')
  ) {
    return new AIServiceError({
      code: 'INVALID_API_KEY',
      status: 403,
      message:
        'Khóa GEMINI_API_KEY không hợp lệ hoặc không có quyền truy cập. Vui lòng kiểm tra lại trong Settings > Secrets.',
      retryable: false,
    });
  }

  if (
    statusProp === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    return new AIServiceError({
      code: 'RATE_LIMITED',
      status: 429,
      message:
        'Hệ thống AI đang chạm giới hạn lưu lượng (429). Vui lòng thử lại sau ít phút hoặc kiểm tra hạn mức API key.',
      retryable: true,
    });
  }

  if (lower.includes('timeout') || lower.includes('deadline_exceeded') || lower.includes('aborted')) {
    return new AIServiceError({
      code: 'TIMEOUT',
      status: 504,
      message: 'Yêu cầu tới Gemini AI bị quá thời gian phản hồi. Vui lòng thử lại.',
      retryable: true,
    });
  }

  if (
    statusProp === 500 ||
    statusProp === 502 ||
    statusProp === 503 ||
    statusProp === 504 ||
    statusProp === 404 ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('not_found') ||
    lower.includes('network') ||
    lower.includes('fetch failed')
  ) {
    return new AIServiceError({
      code: 'OVERLOADED',
      status: 503,
      message: 'Dịch vụ Gemini AI tạm thời quá tải hoặc gián đoạn. Vui lòng thử lại sau giây lát.',
      retryable: true,
    });
  }

  return new AIServiceError({
    code: 'MODEL_ERROR',
    status: 502,
    message: 'Không thể xử lý phản hồi từ Gemini AI lúc này. Vui lòng thử lại.',
    retryable: true,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new AIServiceError({
              code: 'TIMEOUT',
              status: 504,
              message: `Gemini AI timeout after ${timeoutMs}ms`,
              retryable: true,
            })
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function parseGeminiJsonResponse<T = any>(rawText: string): T {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error('Không thể phân tích JSON từ phản hồi AI.');
  }
}

export function computePromptHash(payload: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')
    .slice(0, 32);
}

export interface GenerateWithFallbackResult<T> {
  data: T;
  rawText: string;
  modelName: string;
  fellBack: boolean;
}

/**
 * Generates structured JSON content from Gemini with fast ThinkingLevel.LOW default
 * and immediate dual-model failover: PRIMARY_AI_MODEL (gemini-4-hydrogen) -> FALLBACK_AI_MODEL (gemini-3.1-flash-lite).
 */
export async function generateJsonWithFallback<T>(params: {
  contents: GenerateContentParameters['contents'];
  config: NonNullable<GenerateContentParameters['config']>;
  timeoutMs?: number;
  thinkingLevel?: ThinkingLevel;
  validator?: (parsed: any) => boolean;
}): Promise<GenerateWithFallbackResult<T>> {
  const client = createGeminiClient();
  const baseTimeout = params.timeoutMs ?? 24000;
  let lastError: AIServiceError | null = null;

  for (let modelIdx = 0; modelIdx < AI_MODEL_CHAIN.length; modelIdx++) {
    const modelName = AI_MODEL_CHAIN[modelIdx];
    const isLiteModel = modelName.includes('flash-lite');
    const maxAttempts = 2;
    const modelTimeout = modelIdx === 0 ? baseTimeout : Math.max(baseTimeout, 22000);

    // Use ThinkingLevel.LOW by default so gemini-4-hydrogen does not burn 20s on HIGH reasoning for structured JSON
    const effectiveConfig: NonNullable<GenerateContentParameters['config']> = {
      ...params.config,
      thinkingConfig: params.config.thinkingConfig ?? {
        thinkingLevel: params.thinkingLevel ?? (isLiteModel ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW),
      },
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await withTimeout(
          client.models.generateContent({
            model: modelName,
            contents: params.contents,
            config: effectiveConfig,
          }),
          modelTimeout
        );

        const rawText = response.text || '';
        const parsed = parseGeminiJsonResponse<T>(rawText);

        if (params.validator && !params.validator(parsed)) {
          throw new Error('Phản hồi JSON từ AI không khớp cấu trúc yêu cầu.');
        }

        return {
          data: parsed,
          rawText,
          modelName,
          fellBack: modelIdx > 0,
        };
      } catch (err) {
        const classified = classifyGeminiError(err);
        lastError = classified;
        console.warn(
          `[AI Service] Model=${modelName} attempt=${attempt}/${maxAttempts} failed (${classified.code}):`,
          err instanceof Error ? err.message : String(err)
        );

        // Do not retry or failover on missing/invalid API key
        if (!classified.retryable) {
          throw classified;
        }

        // On TIMEOUT, RATE_LIMITED (429), or OVERLOADED (503) on primary model, fail over IMMEDIATELY to secondary model
        if (
          modelIdx < AI_MODEL_CHAIN.length - 1 &&
          (classified.code === 'TIMEOUT' ||
            classified.code === 'RATE_LIMITED' ||
            classified.code === 'OVERLOADED')
        ) {
          break;
        }

        if (attempt < maxAttempts) {
          await sleep(450 * attempt);
        }
      }
    }
  }

  throw (
    lastError ||
    new AIServiceError({
      code: 'OVERLOADED',
      status: 503,
      message: 'Cả 2 mô hình Gemini AI đều đang bận. Vui lòng thử lại sau ít phút.',
      retryable: true,
    })
  );
}

export interface StreamWithFallbackResult {
  stream: AsyncIterable<{ text?: string }>;
  modelName: string;
  fellBack: boolean;
}

/**
 * Initiates a streaming Gemini call with automatic dual-model failover
 * before the first chunk is emitted.
 */
export async function generateStreamWithFallback(params: {
  contents: GenerateContentParameters['contents'];
  config?: GenerateContentParameters['config'];
  timeoutMs?: number;
}): Promise<StreamWithFallbackResult> {
  const client = createGeminiClient();
  const baseTimeout = params.timeoutMs ?? 20000;
  let lastError: AIServiceError | null = null;

  for (let modelIdx = 0; modelIdx < AI_MODEL_CHAIN.length; modelIdx++) {
    const modelName = AI_MODEL_CHAIN[modelIdx];
    const isLiteModel = modelName.includes('flash-lite');
    const effectiveConfig: GenerateContentParameters['config'] = {
      ...(params.config || {}),
      thinkingConfig: params.config?.thinkingConfig ?? {
        thinkingLevel: isLiteModel ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
      },
    };
    try {
      const stream = await withTimeout(
        client.models.generateContentStream({
          model: modelName,
          contents: params.contents,
          config: effectiveConfig,
        }),
        baseTimeout
      );

      return {
        stream,
        modelName,
        fellBack: modelIdx > 0,
      };
    } catch (err) {
      const classified = classifyGeminiError(err);
      lastError = classified;
      console.warn(
        `[AI Stream] Model=${modelName} failed (${classified.code}):`,
        err instanceof Error ? err.message : String(err)
      );

      if (!classified.retryable) {
        throw classified;
      }
      await sleep(400);
    }
  }

  throw (
    lastError ||
    new AIServiceError({
      code: 'OVERLOADED',
      status: 503,
      message: 'Cả 2 mô hình Gemini AI đều đang bận. Vui lòng thử lại sau giây lát.',
      retryable: true,
    })
  );
}
