/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef } from 'react';
import {
  AIMealAnalysisResult,
  MealLog,
  StudentProfile,
} from '../../types/health';
import { useHealth } from '../../context/HealthContext';
import { apiUrl } from '../../utils/api';
import { calculateCalorieGoalBreakdown } from '../../utils/healthCalculations';
import {
  Camera,
  Sparkles,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Utensils,
  Flame,
  RefreshCw,
  X,
  Plus,
} from 'lucide-react';

interface AIMealAnalyzerProps {
  student: StudentProfile;
}

interface DailyCalorieContext {
  date: string;
  targetDailyCalories: number;
  consumedTodayKcal: number;
  remainingBeforeMealKcal: number;
  remainingAfterMealKcal: number;
}

const VERDICT_CONFIG: Record<
  AIMealAnalysisResult['verdict'],
  { label: string; badgeClass: string }
> = {
  phu_hop: {
    label: 'Phù hợp mục tiêu',
    badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  },
  hoi_du_calo: {
    label: 'Hơi dư Calo',
    badgeClass: 'bg-amber-100 text-amber-800 border-amber-200',
  },
  thieu_dam: {
    label: 'Thiếu đạm (Protein)',
    badgeClass: 'bg-sky-100 text-sky-800 border-sky-200',
  },
  can_dieu_chinh: {
    label: 'Cần điều chỉnh',
    badgeClass: 'bg-rose-100 text-rose-800 border-rose-200',
  },
};

function formatModelLabel(modelName?: string): string {
  if (!modelName) return 'Gemini AI';
  if (modelName.includes('4-hydrogen')) return 'Gemini 4 Hydrogen';
  if (modelName.includes('3.1-flash-lite')) return 'Gemini 3.1 Flash Lite';
  return modelName;
}

async function compressImageToBase64(
  file: File
): Promise<{ base64: string; mimeType: 'image/jpeg'; previewUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Không thể đọc tệp ảnh.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Tệp ảnh không hợp lệ.'));
      img.onload = () => {
        const maxDim = 1024;
        let width = img.width;
        let height = img.height;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Trình duyệt không hỗ trợ nén ảnh.'));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
        const base64 = dataUrl.replace(/^data:image\/jpeg;base64,/, '');
        resolve({ base64, mimeType: 'image/jpeg', previewUrl: dataUrl });
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

export const AIMealAnalyzer: React.FC<AIMealAnalyzerProps> = ({ student }) => {
  const { currentUser, getStudentMetrics, getStudentMeals, addMealLog } = useHealth();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [mealType, setMealType] = useState<'Bữa sáng' | 'Bữa trưa' | 'Bữa tối' | 'Bữa phụ'>(
    'Bữa trưa'
  );
  const [description, setDescription] = useState('');
  const [imageBase64, setImageBase64] = useState<string | null>(null);
  const [imageMime, setImageMime] = useState<'image/jpeg'>('image/jpeg');
  const [imagePreview, setImagePreview] = useState<string | null>(null);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [result, setResult] = useState<AIMealAnalysisResult | null>(null);
  const [dailyContext, setDailyContext] = useState<DailyCalorieContext | null>(null);
  const [modelUsed, setModelUsed] = useState<string | undefined>(undefined);

  const studentMetrics = getStudentMetrics(student.id);
  const latestMetric = studentMetrics[studentMetrics.length - 1];
  const caloriePlan = calculateCalorieGoalBreakdown(
    latestMetric?.bmr || 1550,
    latestMetric?.weight || 65,
    student,
    1.375,
    latestMetric?.visceralFat
  );

  const todayStr = new Date().toISOString().split('T')[0];
  const analyzedMealLogs = getStudentMeals(student.id)
    .filter((m) => m.mealType !== 'Phiếu ăn 30 ngày' && m.estimatedCalories > 0)
    .slice(0, 6);

  const consumedToday = analyzedMealLogs
    .filter((m) => m.date === todayStr)
    .reduce((acc, m) => acc + (m.estimatedCalories || 0), 0);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setSavedSuccess(false);
    try {
      const compressed = await compressImageToBase64(file);
      setImageBase64(compressed.base64);
      setImageMime(compressed.mimeType);
      setImagePreview(compressed.previewUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể xử lý ảnh.');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const clearImage = () => {
    setImageBase64(null);
    setImagePreview(null);
  };

  const handleAnalyze = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!description.trim() && !imageBase64) {
      setError('Vui lòng tải ảnh bữa ăn hoặc nhập mô tả món ăn.');
      return;
    }

    setLoading(true);
    setError(null);
    setSavedSuccess(false);

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (currentUser?.username) {
        headers['x-auth-username'] = currentUser.username;
      }

      const res = await fetch(apiUrl('/api/ai/analyze-meal'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          studentId: student.id,
          mealType,
          description: description.trim(),
          imageBase64: imageBase64 || undefined,
          mimeType: imageBase64 ? imageMime : undefined,
          date: todayStr,
        }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setError(data?.error || 'Không thể phân tích bữa ăn lúc này. Vui lòng thử lại.');
        return;
      }

      setResult(data.analysis);
      setDailyContext(data.dailyContext || null);
      setModelUsed(data.modelName);
    } catch {
      setError('Lỗi kết nối tới máy chủ AI. Vui lòng kiểm tra mạng và thử lại.');
    } finally {
      setLoading(false);
    }
  };

  const handleSaveToMealLog = async () => {
    if (!result) return;
    setSaving(true);
    setError(null);
    try {
      const payload: Omit<MealLog, 'id' | 'loggedAt'> = {
        studentId: student.id,
        date: todayStr,
        mealType,
        imageUrl: '',
        foodDescription: result.foodSummary || description.trim() || mealType,
        estimatedCalories: Math.round(result.totalCalories || 0),
        macros: {
          protein: Math.round(result.protein || 0),
          carbs: Math.round(result.carbs || 0),
          fat: Math.round(result.fat || 0),
        },
        items: result.items,
        trainerComment: result.nutritionAdvice,
        nutritionAdvice: result.nutritionAdvice,
      };
      await addMealLog(payload);
      setSavedSuccess(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể lưu nhật ký bữa ăn.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Daily Calorie Progress Bar */}
      <div className="bg-slate-50 rounded-2xl p-3.5 border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-xl bg-orange-100 text-orange-700 shrink-0">
            <Flame className="w-4 h-4" />
          </div>
          <div>
            <div className="text-xs font-extrabold text-slate-900">
              Hạn mức hôm nay ({todayStr}): {consumedToday} / {caloriePlan.targetDailyCalories} Kcal
            </div>
            <div className="text-[11px] text-slate-500">
              Mục tiêu Macro: Đạm {caloriePlan.recommendedMacros.proteinGrams}g • Tinh bột{' '}
              {caloriePlan.recommendedMacros.carbsGrams}g • Béo {caloriePlan.recommendedMacros.fatGrams}g
            </div>
          </div>
        </div>
        <div className="text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-3 py-1 rounded-xl self-start sm:self-auto">
          Còn lại: {Math.max(0, caloriePlan.targetDailyCalories - consumedToday)} Kcal
        </div>
      </div>

      {/* Input Form */}
      <form
        onSubmit={handleAnalyze}
        className="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200 space-y-4 shadow-2xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Utensils className="w-4 h-4 text-emerald-600" />
            <h4 className="font-extrabold text-slate-900 text-sm">
              Quét Ảnh Hoặc Mô Tả Bữa Ăn Tính Calo &amp; Macro
            </h4>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {(['Bữa sáng', 'Bữa trưa', 'Bữa tối', 'Bữa phụ'] as const).map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => setMealType(type)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer ${
                  mealType === type
                    ? 'bg-emerald-600 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {type}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {/* Image Upload Zone */}
          <div className="md:col-span-1">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={handleFileChange}
              className="hidden"
            />
            {imagePreview ? (
              <div className="relative rounded-xl overflow-hidden border border-slate-200 bg-slate-100 h-40">
                <img
                  src={imagePreview}
                  alt="Ảnh bữa ăn"
                  className="w-full h-full object-cover"
                />
                <button
                  type="button"
                  onClick={clearImage}
                  className="absolute top-2 right-2 p-1 rounded-full bg-slate-900/75 text-white hover:bg-slate-900 cursor-pointer"
                  title="Xóa ảnh"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-full h-40 rounded-xl border-2 border-dashed border-slate-300 hover:border-emerald-500 hover:bg-emerald-50/40 transition-colors flex flex-col items-center justify-center gap-2 text-slate-500 p-4 cursor-pointer"
              >
                <Camera className="w-6 h-6 text-emerald-600" />
                <span className="text-xs font-bold text-slate-700">Chụp / Tải ảnh bữa ăn</span>
                <span className="text-[10px] text-slate-400 text-center">
                  JPG, PNG, WebP (tự nén tối ưu tốc độ)
                </span>
              </button>
            )}
          </div>

          {/* Description Input */}
          <div className="md:col-span-2 flex flex-col justify-between gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">
                Mô tả chi tiết món ăn (tùy chọn nếu đã tải ảnh)
              </label>
              <textarea
                rows={4}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="VD: 1 bát cơm gạo lứt, 150g ức gà áp chảo, 1 đĩa bông cải xanh luộc, 1 quả trứng luộc..."
                className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-emerald-500"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5">
                {[
                  '1 tô phở bò tái nạm ít bánh',
                  '150g ức gà áp chảo + 1 củ khoai lang + rau luộc',
                  '1 ly sữa dinh dưỡng F1 + 1 quả táo',
                ].map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    onClick={() => setDescription(sample)}
                    className="text-[10px] px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 font-medium cursor-pointer"
                  >
                    + {sample}
                  </button>
                ))}
              </div>

              <button
                type="submit"
                disabled={loading}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-extrabold flex items-center gap-1.5 shadow-xs cursor-pointer ml-auto"
              >
                {loading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Đang phân tích bằng AI...</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4" />
                    <span>Phân Tích Calo &amp; Macro</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>

        {error && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}
      </form>

      {/* AI Analysis Result */}
      {result && (
        <div className="bg-white rounded-2xl p-4 sm:p-5 border-2 border-emerald-200 space-y-4 shadow-xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-100">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200 inline-flex items-center gap-1">
                  <Sparkles className="w-3 h-3" />
                  {formatModelLabel(modelUsed)}
                </span>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[10px] font-extrabold border ${
                    VERDICT_CONFIG[result.verdict]?.badgeClass ||
                    'bg-slate-100 text-slate-700 border-slate-200'
                  }`}
                >
                  {VERDICT_CONFIG[result.verdict]?.label || result.verdict} • {result.healthScore}/10
                </span>
              </div>
              <h4 className="font-black text-slate-900 text-sm mt-1.5">{result.foodSummary}</h4>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {savedSuccess ? (
                <span className="px-3 py-1.5 rounded-xl bg-emerald-100 text-emerald-800 text-xs font-bold inline-flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4" />
                  Đã lưu vào nhật ký
                </span>
              ) : (
                <button
                  type="button"
                  onClick={handleSaveToMealLog}
                  disabled={saving}
                  className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {saving ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  <span>Lưu vào Nhật ký bữa ăn</span>
                </button>
              )}
            </div>
          </div>

          {/* Macro Summary Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="p-3 rounded-xl bg-orange-50 border border-orange-200 text-center">
              <div className="text-[10px] font-bold uppercase text-orange-700">Tổng Năng Lượng</div>
              <div className="text-lg font-black text-orange-950 mt-0.5">
                {result.totalCalories} <span className="text-xs font-bold">Kcal</span>
              </div>
            </div>
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-center">
              <div className="text-[10px] font-bold uppercase text-emerald-700">Đạm (Protein)</div>
              <div className="text-lg font-black text-emerald-950 mt-0.5">{result.protein}g</div>
            </div>
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-center">
              <div className="text-[10px] font-bold uppercase text-amber-700">Tinh bột (Carbs)</div>
              <div className="text-lg font-black text-amber-950 mt-0.5">{result.carbs}g</div>
            </div>
            <div className="p-3 rounded-xl bg-sky-50 border border-sky-200 text-center">
              <div className="text-[10px] font-bold uppercase text-sky-700">Chất béo (Fat)</div>
              <div className="text-lg font-black text-sky-950 mt-0.5">{result.fat}g</div>
            </div>
          </div>

          {/* Itemized Breakdown */}
          {Array.isArray(result.items) && result.items.length > 0 && (
            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <th className="py-2 px-3 font-bold">Món ăn</th>
                    <th className="py-2 px-3 font-bold">Khẩu phần</th>
                    <th className="py-2 px-3 font-bold text-right">Calo</th>
                    <th className="py-2 px-3 font-bold text-right">Đạm / Carb / Béo</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {result.items.map((item, idx) => (
                    <tr key={idx}>
                      <td className="py-2 px-3 font-semibold text-slate-800">{item.name}</td>
                      <td className="py-2 px-3 text-slate-500">{item.portion}</td>
                      <td className="py-2 px-3 text-right font-bold text-orange-700">
                        {item.calories} Kcal
                      </td>
                      <td className="py-2 px-3 text-right text-slate-600 tabular-nums">
                        {item.protein}g / {item.carbs}g / {item.fat}g
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Advice & Remaining Context */}
          <div className="space-y-2">
            <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs text-emerald-950 leading-relaxed">
              <strong>Nhận xét từ AI:</strong> {result.nutritionAdvice}
            </div>
            {result.suggestedSwap && (
              <div className="p-3 rounded-xl bg-amber-50/70 border border-amber-200 text-xs text-amber-950 leading-relaxed">
                <strong>Gợi ý tối ưu:</strong> {result.suggestedSwap}
              </div>
            )}
            {dailyContext && (
              <div className="text-[11px] text-slate-500 flex items-center justify-between pt-1">
                <span>
                  Sau bữa này, hạn mức còn lại hôm nay:{' '}
                  <strong
                    className={
                      dailyContext.remainingAfterMealKcal < 0
                        ? 'text-rose-600'
                        : 'text-emerald-700'
                    }
                  >
                    {dailyContext.remainingAfterMealKcal} Kcal
                  </strong>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setResult(null);
                    setSavedSuccess(false);
                  }}
                  className="text-slate-500 hover:text-slate-800 inline-flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Phân tích bữa khác</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Recent Logged AI Meals */}
      {analyzedMealLogs.length > 0 && (
        <div className="bg-white rounded-2xl p-4 border border-slate-200 space-y-2.5">
          <h5 className="text-xs font-extrabold text-slate-800 uppercase tracking-wider">
            Bữa Ăn Đã Ghi Nhận Gần Đây
          </h5>
          <div className="divide-y divide-slate-100">
            {analyzedMealLogs.map((m) => (
              <div
                key={m.id}
                className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 font-bold text-[10px]">
                      {m.mealType}
                    </span>
                    <span className="text-[11px] text-slate-400">{m.date}</span>
                    <span className="font-bold text-slate-800 truncate">{m.foodDescription}</span>
                  </div>
                  {m.trainerComment && (
                    <p className="text-[11px] text-slate-500 mt-0.5 line-clamp-1">
                      {m.trainerComment}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0 text-[11px] tabular-nums">
                  <span className="font-extrabold text-orange-700">{m.estimatedCalories} Kcal</span>
                  <span className="text-slate-400">•</span>
                  <span className="text-slate-600">
                    P:{m.macros?.protein || 0}g C:{m.macros?.carbs || 0}g F:{m.macros?.fat || 0}g
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
