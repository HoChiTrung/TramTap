/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import { AIInterventionPlanRecord, AIPlanDayMenu, StudentProfile } from '../../types/health';
import { useHealth } from '../../context/HealthContext';
import { apiUrl } from '../../utils/api';
import { detectAnomalies } from '../../utils/healthCalculations';
import {
  Sparkles,
  Loader2,
  AlertTriangle,
  Utensils,
  CheckCircle2,
  Trash2,
  Calendar,
  AlertCircle,
  Copy,
  Check,
  ShoppingBasket,
} from 'lucide-react';

interface AIPlanGeneratorProps {
  student: StudentProfile;
  mode: 'trainer' | 'student';
}

const FOCUS_OPTIONS: Array<{
  key: AIInterventionPlanRecord['focusType'];
  label: string;
  desc: string;
}> = [
  {
    key: 'plateau_break',
    label: 'Phá chững cân',
    desc: 'Kiểm soát tinh bột tinh chế, giữ đạm cao & đổi món liên tục',
  },
  {
    key: 'visceral_fat',
    label: 'Giảm mỡ nội tạng',
    desc: 'Cắt đường, đồ chiên rán, ưu tiên rau xanh & cá giàu Omega-3',
  },
  {
    key: 'muscle_gain',
    label: 'Tăng cơ giảm mỡ',
    desc: 'Tối ưu đạm nạc mỗi bữa kết hợp tinh bột hấp thu chậm',
  },
  {
    key: 'balanced',
    label: 'Cân bằng bền vững',
    desc: 'Món ăn gia đình Việt Nam dễ nấu, dễ duy trì lâu dài',
  },
];

function formatModelLabel(modelName?: string): string {
  if (!modelName) return 'Gemini AI';
  if (modelName.includes('4-hydrogen')) return 'Gemini 4 Hydrogen';
  if (modelName.includes('3.1-flash-lite')) return 'Gemini 3.1 Flash Lite';
  return modelName;
}

function buildCopyText(studentName: string, plan: AIInterventionPlanRecord): string {
  const c = plan.planContent;
  const lines: string[] = [
    `THỰC ĐƠN 7 NGÀY CHO ${studentName.toUpperCase()}`,
    `${c.title}`,
    `Mục tiêu ngày: ${c.targetDailyCalories} Kcal (Đạm ${c.targetMacros.protein}g • Carb ${c.targetMacros.carbs}g • Béo ${c.targetMacros.fat}g)`,
    '',
  ];

  if (Array.isArray(c.dailyMenus) && c.dailyMenus.length > 0) {
    for (const day of c.dailyMenus) {
      lines.push(
        `📅 ${day.dayLabel.toUpperCase()} (${day.theme}) — Tổng: ${day.totalCalories} Kcal | P:${day.totalProtein}g C:${day.totalCarbs}g F:${day.totalFat}g`
      );
      for (const m of day.meals) {
        lines.push(`  • ${m.mealTime}: ${m.dishes} (${m.calories} Kcal)`);
      }
      lines.push('');
    }
  } else if (Array.isArray(c.mealPlan)) {
    for (const m of c.mealPlan) {
      lines.push(`• ${m.mealTime}: ${m.dishes}${m.gramsDetail ? ` (${m.gramsDetail})` : ''} — ${m.calories} Kcal`);
    }
    lines.push('');
  }

  const tips = c.shoppingTips || c.keyCheckpoints || [];
  if (tips.length > 0) {
    lines.push('🛒 Mẹo chuẩn bị & đi chợ tuần:');
    for (const t of tips) {
      lines.push(`  - ${t}`);
    }
  }

  return lines.join('\n').trim();
}

export const AIPlanGenerator: React.FC<AIPlanGeneratorProps> = ({ student, mode }) => {
  const { currentUser, getStudentMetrics } = useHealth();
  const studentMetrics = getStudentMetrics(student.id);
  const latestMetric = studentMetrics[studentMetrics.length - 1];
  const anomalies = latestMetric ? detectAnomalies(student, latestMetric, studentMetrics) : [];

  const hasPlateau = anomalies.some((a) => a.type === 'PLATEAU');
  const hasHighVisceral = anomalies.some((a) => a.type === 'VISCERAL_FAT_HIGH');

  const defaultFocus: AIInterventionPlanRecord['focusType'] = hasPlateau
    ? 'plateau_break'
    : hasHighVisceral
    ? 'visceral_fat'
    : 'balanced';

  const [focusType, setFocusType] = useState<AIInterventionPlanRecord['focusType']>(defaultFocus);
  const [notes, setNotes] = useState('');
  const [plans, setPlans] = useState<AIInterventionPlanRecord[]>([]);
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null);
  const [selectedDayIdx, setSelectedDayIdx] = useState<number | 'all'>(0);
  const [loadingList, setLoadingList] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setFocusType(defaultFocus);
  }, [student.id, defaultFocus]);

  useEffect(() => {
    if (!generating) {
      setElapsedSec(0);
      return;
    }
    const timer = setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [generating]);

  useEffect(() => {
    let active = true;
    setLoadingList(true);
    setError(null);
    fetch(apiUrl(`/api/ai/plans/${student.id}`))
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (active && Array.isArray(data)) {
          setPlans(data);
          setSelectedPlanId(data[0]?.id || null);
          setSelectedDayIdx(0);
        }
      })
      .catch(() => {
        if (active) setPlans([]);
      })
      .finally(() => {
        if (active) setLoadingList(false);
      });
    return () => {
      active = false;
    };
  }, [student.id]);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setGenerating(true);
    setError(null);
    setCopied(false);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (currentUser?.username) {
        headers['x-auth-username'] = currentUser.username;
      }

      const res = await fetch(apiUrl('/api/ai/generate-plan'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          studentId: student.id,
          focusType,
          notes: notes.trim(),
          authorRole: currentUser?.role || (mode === 'student' ? 'student' : 'trainer'),
        }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success || !data.plan) {
        setError(data?.error || 'Không thể tạo thực đơn 7 ngày lúc này. Vui lòng thử lại.');
        return;
      }

      setPlans((prev) => [data.plan, ...prev]);
      setSelectedPlanId(data.plan.id);
      setSelectedDayIdx(0);
      setNotes('');
    } catch {
      setError('Lỗi kết nối tới máy chủ AI. Vui lòng thử lại sau.');
    } finally {
      setGenerating(false);
    }
  };

  const handleDeletePlan = async (planId: string) => {
    const res = await fetch(apiUrl(`/api/ai/plans/${planId}`), { method: 'DELETE' }).catch(
      () => null
    );
    if (res && res.ok) {
      setPlans((prev) => {
        const next = prev.filter((p) => p.id !== planId);
        if (selectedPlanId === planId) {
          setSelectedPlanId(next[0]?.id || null);
        }
        return next;
      });
    }
  };

  const handleCopyPlan = async (plan: AIInterventionPlanRecord) => {
    try {
      await navigator.clipboard.writeText(buildCopyText(student.fullName, plan));
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard fallback ignored silently
    }
  };

  const activePlan = plans.find((p) => p.id === selectedPlanId) || plans[0] || null;
  const dailyMenus: AIPlanDayMenu[] =
    activePlan && Array.isArray(activePlan.planContent.dailyMenus)
      ? activePlan.planContent.dailyMenus
      : [];
  const legacyMealPlan =
    activePlan && Array.isArray(activePlan.planContent.mealPlan)
      ? activePlan.planContent.mealPlan
      : [];
  const tips =
    activePlan?.planContent.shoppingTips || activePlan?.planContent.keyCheckpoints || [];

  const visibleDays: AIPlanDayMenu[] =
    selectedDayIdx === 'all'
      ? dailyMenus
      : dailyMenus[selectedDayIdx]
      ? [dailyMenus[selectedDayIdx]]
      : dailyMenus.slice(0, 1);

  return (
    <div className="space-y-4">
      {/* Anomaly Auto-Alert Banner */}
      {anomalies.length > 0 && (
        <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-300 flex items-start gap-2.5 text-xs">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-extrabold text-amber-950">
              Hệ thống phát hiện {anomalies.length} lưu ý dinh dưỡng cho {student.fullName}:
            </div>
            <ul className="list-disc pl-4 space-y-0.5 text-amber-900">
              {anomalies.map((a, idx) => (
                <li key={idx}>
                  <strong>{a.title}:</strong> {a.message}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* Generator Controls */}
      <form
        onSubmit={handleGenerate}
        className="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200 space-y-4 shadow-2xs"
      >
        <div>
          <h4 className="font-extrabold text-slate-900 text-sm flex items-center gap-2">
            <Utensils className="w-4 h-4 text-emerald-600" />
            <span>Tạo Thực Đơn Món Việt 7 Ngày Bằng Gemini AI</span>
          </h4>
          <p className="text-xs text-slate-500 mt-0.5">
            Thiết kế đủ 7 ngày (Thứ 2 – Chủ Nhật, 4 bữa/ngày) bám sát mục tiêu Calo, Đạm và chỉ số BIA của học viên.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          {FOCUS_OPTIONS.map((opt) => {
            const active = focusType === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                onClick={() => setFocusType(opt.key)}
                className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                  active
                    ? 'border-emerald-500 bg-emerald-50 ring-2 ring-emerald-500/15'
                    : 'border-slate-200 bg-white hover:bg-slate-50'
                }`}
              >
                <div
                  className={`text-xs font-extrabold ${
                    active ? 'text-emerald-900' : 'text-slate-800'
                  }`}
                >
                  {opt.label}
                </div>
                <div className="text-[10.5px] text-slate-500 mt-0.5 leading-snug">{opt.desc}</div>
              </button>
            );
          })}
        </div>

        <div className="flex flex-col sm:flex-row gap-2.5">
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Ghi chú sở thích / dị ứng (tùy chọn): VD: Không ăn hải sản, ăn chay thứ 2, thích ức gà & trứng..."
            className="flex-1 rounded-xl border border-slate-200 px-3.5 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-emerald-500"
          />
          <button
            type="submit"
            disabled={generating}
            className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-extrabold inline-flex items-center justify-center gap-1.5 shadow-xs cursor-pointer shrink-0"
          >
            {generating ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Đang tạo thực đơn 7 ngày... ({elapsedSec}s)</span>
              </>
            ) : (
              <>
                <Sparkles className="w-4 h-4" />
                <span>Tạo Thực Đơn 7 Ngày AI</span>
              </>
            )}
          </button>
        </div>

        {error && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}
      </form>

      {/* Plan History Tabs */}
      {plans.length > 1 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          <span className="text-[11px] font-bold text-slate-500 shrink-0">Thực đơn đã lưu:</span>
          {plans.map((p, idx) => (
            <button
              key={p.id}
              type="button"
              onClick={() => {
                setSelectedPlanId(p.id);
                setSelectedDayIdx(0);
              }}
              className={`px-3 py-1 rounded-lg text-[11px] font-bold whitespace-nowrap border cursor-pointer transition-colors ${
                activePlan?.id === p.id
                  ? 'bg-emerald-600 text-white border-emerald-600'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              #{plans.length - idx} • {new Date(p.createdAt).toLocaleDateString('vi-VN')} (
              {p.calorieTarget} Kcal)
            </button>
          ))}
        </div>
      )}

      {/* Active Plan Display */}
      {loadingList ? (
        <div className="p-8 text-center text-xs text-slate-400 flex items-center justify-center gap-2 bg-white rounded-2xl border border-slate-200">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Đang tải thực đơn đã lưu...</span>
        </div>
      ) : activePlan ? (
        <div className="bg-white rounded-2xl p-4 sm:p-5 border border-emerald-200 shadow-xs space-y-5">
          {/* Plan Header */}
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 pb-3 border-b border-slate-100">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200 inline-flex items-center gap-1">
                  <Sparkles className="w-3 h-3" />
                  {formatModelLabel(activePlan.modelName)}
                </span>
                <span className="text-[11px] text-slate-500 inline-flex items-center gap-1">
                  <Calendar className="w-3 h-3" />
                  Tạo ngày {new Date(activePlan.createdAt).toLocaleString('vi-VN')}
                </span>
              </div>
              <h4 className="font-black text-slate-900 text-base">
                {activePlan.planContent.title}
              </h4>
              <p className="text-xs text-slate-600 leading-relaxed">
                {activePlan.planContent.strategySummary}
              </p>
            </div>

            <div className="flex items-center gap-1.5 shrink-0 self-start">
              <button
                type="button"
                onClick={() => handleCopyPlan(activePlan)}
                className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-emerald-50 hover:text-emerald-800 text-slate-700 text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                title="Sao chép toàn bộ thực đơn 7 ngày để gửi Zalo"
              >
                {copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    <span>Đã chép</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Chép gửi Zalo</span>
                  </>
                )}
              </button>
              {mode === 'trainer' && (
                <button
                  type="button"
                  onClick={() => handleDeletePlan(activePlan.id)}
                  className="p-2 rounded-xl text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                  title="Xóa thực đơn này"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {/* Macro Targets */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-center">
            <div className="p-2.5 rounded-xl bg-orange-50 border border-orange-200">
              <div className="text-[10px] font-bold text-orange-700 uppercase">Mục tiêu Calo/ngày</div>
              <div className="text-base font-black text-orange-950">
                {activePlan.planContent.targetDailyCalories} Kcal
              </div>
            </div>
            <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200">
              <div className="text-[10px] font-bold text-emerald-700 uppercase">Đạm (Protein)</div>
              <div className="text-base font-black text-emerald-950">
                {activePlan.planContent.targetMacros.protein}g
              </div>
            </div>
            <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200">
              <div className="text-[10px] font-bold text-amber-700 uppercase">Tinh bột (Carbs)</div>
              <div className="text-base font-black text-amber-950">
                {activePlan.planContent.targetMacros.carbs}g
              </div>
            </div>
            <div className="p-2.5 rounded-xl bg-sky-50 border border-sky-200">
              <div className="text-[10px] font-bold text-sky-700 uppercase">Chất béo (Fat)</div>
              <div className="text-base font-black text-sky-950">
                {activePlan.planContent.targetMacros.fat}g
              </div>
            </div>
          </div>

          {/* 7-Day Selector & Menus */}
          {dailyMenus.length > 0 ? (
            <div className="space-y-4">
              {/* Day Tabs */}
              <div className="flex flex-wrap items-center gap-1.5">
                {dailyMenus.map((day, idx) => {
                  const isActive = selectedDayIdx === idx;
                  return (
                    <button
                      key={`${day.dayLabel}-${idx}`}
                      type="button"
                      onClick={() => setSelectedDayIdx(idx)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-emerald-600 text-white border-emerald-600 shadow-2xs'
                          : 'bg-slate-50 hover:bg-emerald-50 text-slate-700 border-slate-200'
                      }`}
                    >
                      {day.dayLabel}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setSelectedDayIdx('all')}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer ml-auto ${
                    selectedDayIdx === 'all'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-200'
                  }`}
                >
                  Xem cả {dailyMenus.length} ngày
                </button>
              </div>

              {/* Visible Day Cards */}
              <div className="space-y-4">
                {visibleDays.map((day, dIdx) => (
                  <div
                    key={`${day.dayLabel}-${dIdx}`}
                    className="rounded-2xl border border-slate-200 overflow-hidden bg-slate-50/40"
                  >
                    <div className="px-4 py-2.5 bg-slate-100/80 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="px-2.5 py-0.5 rounded-lg bg-emerald-600 text-white text-xs font-extrabold">
                          {day.dayLabel}
                        </span>
                        <span className="text-xs font-bold text-slate-800">{day.theme}</span>
                      </div>
                      <div className="text-[11px] font-bold text-slate-700 tabular-nums flex items-center gap-2">
                        <span className="text-orange-700">{day.totalCalories} Kcal</span>
                        <span className="text-slate-300">•</span>
                        <span>
                          P: {day.totalProtein}g • C: {day.totalCarbs}g • F: {day.totalFat}g
                        </span>
                      </div>
                    </div>

                    <div className="p-3.5 grid grid-cols-1 md:grid-cols-2 gap-3">
                      {day.meals.map((meal, mIdx) => (
                        <div
                          key={mIdx}
                          className="p-3 rounded-xl bg-white border border-slate-200/90 space-y-1.5 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-extrabold text-emerald-900">{meal.mealTime}</span>
                            <span className="px-2 py-0.5 rounded-md bg-orange-50 text-orange-800 border border-orange-200 font-extrabold text-[10.5px]">
                              {meal.calories} Kcal
                            </span>
                          </div>
                          <p className="text-slate-800 font-medium leading-relaxed">
                            {meal.dishes}
                          </p>
                          <div className="text-[10.5px] text-slate-500 pt-1 border-t border-slate-100 tabular-nums">
                            Đạm: <strong className="text-slate-700">{meal.protein}g</strong> • Carb:{' '}
                            <strong className="text-slate-700">{meal.carbs}g</strong> • Béo:{' '}
                            <strong className="text-slate-700">{meal.fat}g</strong>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : legacyMealPlan.length > 0 ? (
            /* Backward compatibility for older 1-day plans stored before 7-day upgrade */
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {legacyMealPlan.map((meal, idx) => (
                <div
                  key={idx}
                  className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/50 space-y-1.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-extrabold text-emerald-900">{meal.mealTime}</span>
                    <span className="px-2 py-0.5 rounded-md bg-orange-100 text-orange-800 font-extrabold text-[10.5px]">
                      {meal.calories} Kcal
                    </span>
                  </div>
                  <div className="font-bold text-slate-800">{meal.dishes}</div>
                  {meal.gramsDetail && (
                    <div className="text-[11px] text-slate-600">{meal.gramsDetail}</div>
                  )}
                  <div className="text-[10.5px] text-slate-500 pt-1 border-t border-slate-200/70 tabular-nums">
                    Đạm: <strong>{meal.protein}g</strong> • Carb: <strong>{meal.carbs}g</strong> •
                    Béo: <strong>{meal.fat}g</strong>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {/* Shopping & Prep Tips */}
          {tips.length > 0 && (
            <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 space-y-1.5 text-xs">
              <div className="font-extrabold text-emerald-950 flex items-center gap-1.5">
                <ShoppingBasket className="w-4 h-4 text-emerald-600" />
                <span>Mẹo đi chợ &amp; chuẩn bị đồ ăn gọn nhẹ cho cả tuần:</span>
              </div>
              <ul className="list-disc pl-5 space-y-1 text-emerald-900">
                {tips.map((tip, idx) => (
                  <li key={idx} className="leading-relaxed">
                    {tip}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
            <span>
              Tổng Calo &amp; Macro mỗi ngày được hệ thống tự cộng soát trực tiếp từ 4 bữa ăn.
            </span>
          </div>
        </div>
      ) : (
        <div className="p-8 text-center bg-white rounded-2xl border border-slate-200 text-xs text-slate-500">
          Chưa có thực đơn 7 ngày cho <strong>{student.fullName}</strong>. Chọn trọng tâm dinh dưỡng ở
          trên và bấm <strong>"Tạo Thực Đơn 7 Ngày AI"</strong> để AI lên thực đơn món Việt chi tiết!
        </div>
      )}
    </div>
  );
};
