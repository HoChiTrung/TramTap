/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import { useHealth } from '../../context/HealthContext';
import { AIWorkspacePanel } from './AIWorkspacePanel';
import {
  Sparkles,
  X,
  Maximize2,
  Minimize2,
  Bot,
  ChevronDown,
} from 'lucide-react';

export const FloatingAIAssistant: React.FC = () => {
  const { currentUser, role, isAdmin, students, selectedStudent } = useHealth();

  const [isOpen, setIsOpen] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [activeStudentId, setActiveStudentId] = useState<string>('');

  // Keep floating assistant's active student synced with current selectedStudent (or first student)
  useEffect(() => {
    if (selectedStudent?.id) {
      setActiveStudentId(selectedStudent.id);
    } else if (students.length > 0 && !activeStudentId) {
      setActiveStudentId(students[0].id);
    }
  }, [selectedStudent?.id, students, activeStudentId]);

  // Lock page scroll while full-screen expanded on mobile/desktop
  useEffect(() => {
    if (!isOpen || !isExpanded) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen, isExpanded]);

  if (!currentUser) return null;

  const mode: 'trainer' | 'student' = role === 'student' ? 'student' : 'trainer';
  const activeStudent =
    mode === 'student'
      ? selectedStudent
      : students.find((s) => s.id === activeStudentId) || selectedStudent || students[0] || null;

  // Hide if admin/trainer has no students yet or student profile hasn't loaded
  if (!activeStudent) return null;

  return (
    <div className="no-print">
      {/* Floating Assistant Drawer / Fullscreen Panel */}
      {isOpen && (
        <div
          className={`fixed z-50 bg-white flex flex-col overflow-hidden transition-all duration-200 ${
            isExpanded
              ? 'inset-0 w-full h-[100dvh] rounded-none border-0 shadow-none'
              : 'inset-x-3 bottom-20 sm:inset-x-auto sm:right-5 sm:bottom-20 sm:w-[460px] md:w-[520px] max-h-[82dvh] rounded-3xl border border-slate-200/90 shadow-2xl'
          }`}
        >
          {/* Drawer Header */}
          <div className="px-4 py-3 bg-gradient-to-r from-emerald-950 via-teal-900 to-slate-900 text-white flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-emerald-500/20 border border-emerald-400/30 flex items-center justify-center shrink-0">
                <Sparkles className="w-4 h-4 text-emerald-300" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs sm:text-sm font-black tracking-tight truncate">
                    Trợ Lý AI FitTrack
                  </span>
                  <span className="px-1.5 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 text-[9.5px] font-bold border border-emerald-400/30 shrink-0">
                    Gemini AI
                  </span>
                </div>

                {/* Student context / switcher for trainer & admin */}
                {mode === 'trainer' && students.length > 1 ? (
                  <div className="relative inline-flex items-center mt-0.5 max-w-full">
                    <select
                      aria-label="Chọn học viên để hỏi AI"
                      value={activeStudent.id}
                      onChange={(e) => setActiveStudentId(e.target.value)}
                      className="appearance-none bg-white/10 hover:bg-white/15 text-emerald-100 text-[11px] font-semibold rounded-lg pl-2 pr-6 py-0.5 border border-white/15 focus:outline-none focus:ring-1 focus:ring-emerald-400 cursor-pointer max-w-[220px] truncate"
                    >
                      {students.map((s) => (
                        <option key={s.id} value={s.id} className="text-slate-900">
                          HV: {s.fullName}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="w-3 h-3 text-emerald-200 pointer-events-none -ml-4" />
                  </div>
                ) : (
                  <p className="text-[11px] text-emerald-200/90 truncate">
                    Hồ sơ: {activeStudent.fullName}
                  </p>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => setIsExpanded((prev) => !prev)}
                className="px-2 py-1.5 rounded-xl text-slate-200 hover:text-white hover:bg-white/10 transition-colors cursor-pointer inline-flex items-center gap-1 text-[11px] font-bold"
                title={isExpanded ? 'Thu nhỏ khung trợ lý' : 'Mở rộng toàn màn hình'}
              >
                {isExpanded ? (
                  <>
                    <Minimize2 className="w-4 h-4" />
                    <span className="hidden sm:inline">Thu nhỏ</span>
                  </>
                ) : (
                  <>
                    <Maximize2 className="w-4 h-4" />
                    <span className="hidden sm:inline">Toàn màn hình</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsOpen(false);
                  setIsExpanded(false);
                }}
                className="p-1.5 rounded-xl text-slate-300 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                title="Đóng Trợ lý AI"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Drawer Body */}
          <div
            className={`flex-1 min-h-0 flex flex-col bg-slate-50/70 ${
              isExpanded ? 'p-2.5 sm:p-4 overflow-hidden' : 'p-3 sm:p-4 overflow-y-auto'
            }`}
          >
            <AIWorkspacePanel
              student={activeStudent}
              mode={isAdmin ? 'trainer' : mode}
              compact
              fullHeight={isExpanded}
            />
          </div>
        </div>
      )}

      {/* Floating Launcher Button (FAB) — compact robot icon only */}
      {!(isOpen && isExpanded) && (
        <button
          type="button"
          onClick={() => setIsOpen((prev) => !prev)}
          aria-label={isOpen ? 'Đóng Trợ lý AI' : 'Mở Trợ lý AI'}
          title={isOpen ? 'Đóng Trợ lý AI' : 'Trợ Lý AI'}
          className={`fixed bottom-5 right-5 z-50 w-12 h-12 flex items-center justify-center rounded-full shadow-lg transition-all duration-200 cursor-pointer border ${
            isOpen
              ? 'bg-slate-900 hover:bg-slate-800 text-white border-slate-700'
              : 'bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-700 hover:from-emerald-500 hover:to-teal-600 text-white border-emerald-400/40 shadow-emerald-600/30 hover:shadow-xl hover:scale-105'
          }`}
        >
          {isOpen ? (
            <X className="w-5 h-5" />
          ) : (
            <span className="relative flex items-center justify-center">
              <Bot className="w-6 h-6" />
              <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-amber-300 ring-2 ring-emerald-600" />
            </span>
          )}
        </button>
      )}
    </div>
  );
};
