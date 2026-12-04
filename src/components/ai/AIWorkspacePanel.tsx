/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { StudentProfile } from '../../types/health';
import { AICoachChat } from './AICoachChat';
import { AIMealAnalyzer } from './AIMealAnalyzer';
import { AIPlanGenerator } from './AIPlanGenerator';
import { MessageSquare, Camera, ClipboardList, Sparkles } from 'lucide-react';

// Feature flag: tạm thời ẩn tính năng "Thực đơn 7 ngày AI" (bật lại = true khi cần)
const SHOW_MEAL_PLAN_7_DAYS = false;

interface AIWorkspacePanelProps {
  student: StudentProfile;
  mode: 'trainer' | 'student';
  defaultSection?: 'chat' | 'meal' | 'plan';
  compact?: boolean;
  fullHeight?: boolean;
}

export const AIWorkspacePanel: React.FC<AIWorkspacePanelProps> = ({
  student,
  mode,
  defaultSection = 'chat',
  compact = false,
  fullHeight = false,
}) => {
  const safeDefault =
    !SHOW_MEAL_PLAN_7_DAYS && defaultSection === 'plan' ? 'chat' : defaultSection;
  const [section, setSection] = useState<'chat' | 'meal' | 'plan'>(safeDefault);

  const allSections = [
    {
      key: 'chat' as const,
      label: 'Hỏi–Đáp AI',
      fullLabel: 'Hỏi–Đáp Trợ Lý AI',
      desc: 'Tư vấn theo hồ sơ BIA',
      icon: MessageSquare,
      enabled: true,
    },
    {
      key: 'meal' as const,
      label: 'Quét Bữa Ăn',
      fullLabel: 'Quét Bữa Ăn Tính Calo',
      desc: 'Nhận diện ảnh / mô tả món',
      icon: Camera,
      enabled: true,
    },
    {
      key: 'plan' as const,
      label: 'Thực Đơn 7 Ngày',
      fullLabel: 'Thực Đơn 7 Ngày AI',
      desc: 'Thực đơn món Việt Thứ 2 – CN',
      icon: ClipboardList,
      enabled: SHOW_MEAL_PLAN_7_DAYS,
    },
  ];

  const sections = allSections.filter((s) => s.enabled);

  if (compact) {
    return (
      <div
        className={
          fullHeight
            ? 'flex-1 min-h-0 flex flex-col gap-2.5 max-w-4xl w-full mx-auto'
            : 'space-y-3'
        }
      >
        {/* Compact Segmented Switcher inside Floating Assistant */}
        <div
          className={`grid gap-1.5 p-1 rounded-2xl bg-slate-100 border border-slate-200 shrink-0 ${
            sections.length === 2 ? 'grid-cols-2' : 'grid-cols-3'
          }`}
        >
          {sections.map((s) => {
            const Icon = s.icon;
            const active = section === s.key;
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => setSection(s.key)}
                className={`py-2 px-3 rounded-xl text-xs font-extrabold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                  active
                    ? 'bg-white text-emerald-800 shadow-xs border border-emerald-200/80'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-emerald-600' : ''}`} />
                <span className="truncate">{s.label}</span>
              </button>
            );
          })}
        </div>

        {/* Active Tool */}
        {section === 'chat' && (
          <AICoachChat student={student} mode={mode} fullHeight={fullHeight} />
        )}
        {section === 'meal' && (
          <div className={fullHeight ? 'flex-1 min-h-0 overflow-y-auto pr-0.5' : ''}>
            <AIMealAnalyzer student={student} />
          </div>
        )}
        {SHOW_MEAL_PLAN_7_DAYS && section === 'plan' && (
          <div className={fullHeight ? 'flex-1 min-h-0 overflow-y-auto pr-0.5' : ''}>
            <AIPlanGenerator student={student} mode={mode} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Full Banner & Sub-switcher */}
      <div className="bg-gradient-to-r from-emerald-950 via-teal-900 to-slate-900 rounded-2xl sm:rounded-3xl p-4 sm:p-5 text-white shadow-md space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-1.5 text-emerald-300 text-[11px] font-bold uppercase tracking-wider">
              <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
              <span>Trung Tâm Trợ Lý AI Thực Chiến</span>
            </div>
            <h3 className="text-base sm:text-lg font-black mt-0.5">
              Hồ Sơ Đang Kết Nối: {student.fullName}
            </h3>
          </div>
          <div className="text-[11px] text-emerald-200/90 bg-white/10 border border-white/15 px-3 py-1.5 rounded-xl self-start sm:self-auto">
            Chạy trên Gemini 4 Hydrogen • Dự phòng tự động 3.1 Flash Lite
          </div>
        </div>

        <div
          className={`grid grid-cols-1 gap-2 ${
            sections.length === 2 ? 'sm:grid-cols-2' : 'sm:grid-cols-3'
          }`}
        >
          {sections.map((s) => {
            const Icon = s.icon;
            const active = section === s.key;
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => setSection(s.key)}
                className={`p-3 rounded-xl text-left transition-all flex items-center gap-3 cursor-pointer border ${
                  active
                    ? 'bg-white text-slate-900 border-white shadow-sm'
                    : 'bg-white/10 hover:bg-white/15 text-white border-white/15'
                }`}
              >
                <div
                  className={`p-2 rounded-lg shrink-0 ${
                    active ? 'bg-emerald-100 text-emerald-700' : 'bg-white/10 text-emerald-300'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-extrabold truncate">{s.fullLabel}</div>
                  <div
                    className={`text-[10.5px] truncate ${
                      active ? 'text-slate-500' : 'text-slate-300'
                    }`}
                  >
                    {s.desc}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Section */}
      {section === 'chat' && <AICoachChat student={student} mode={mode} />}
      {section === 'meal' && <AIMealAnalyzer student={student} />}
      {SHOW_MEAL_PLAN_7_DAYS && section === 'plan' && (
        <AIPlanGenerator student={student} mode={mode} />
      )}
    </div>
  );
};
