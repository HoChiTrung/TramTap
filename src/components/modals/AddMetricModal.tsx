/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef } from 'react';
import { StudentProfile, HealthMetricRecord, BodyTypeClassification } from '../../types/health';
import { useHealth } from '../../context/HealthContext';
import { calculateHealthScore } from '../../utils/healthCalculations';
import { X, AlertTriangle, Scale, Sparkles } from 'lucide-react';

interface AddMetricModalProps {
  student: StudentProfile;
  latestMetric?: HealthMetricRecord;
  editingMetric?: HealthMetricRecord | null;
  onClose: () => void;
}

/**
 * Smart decimal input formatter:
 * - Converts ',' to '.' and strips invalid characters.
 * - Never interferes when the user is deleting (Backspace) or already typed '.'.
 * - Auto-inserts '.' after `intDigits` digits when typing continuously
 *   (e.g. '347' -> '34.7', '123' -> '12.3', '28' -> '2.8').
 */
function formatSmartDecimal(
  raw: string,
  prev: string,
  opts: {
    intDigits: number;
    maxDecimals?: number;
    minAutoSplit?: number;
    allowExactTen?: boolean;
    maxInteger?: number;
  }
): string {
  const { intDigits, maxDecimals = 1, minAutoSplit, allowExactTen = false, maxInteger } = opts;

  let cleaned = raw.replace(/,/g, '.').replace(/[^0-9.]/g, '');
  const firstDot = cleaned.indexOf('.');
  if (firstDot !== -1) {
    cleaned =
      cleaned.slice(0, firstDot + 1) + cleaned.slice(firstDot + 1).replace(/\./g, '');
  }

  // Do not auto-format when deleting characters
  if (cleaned.length < prev.length) {
    return cleaned;
  }

  // Respect explicit decimal point entered by user
  if (cleaned.includes('.')) {
    const [intPart, decPart = ''] = cleaned.split('.');
    return `${intPart}.${decPart.slice(0, maxDecimals)}`;
  }

  // Auto-split 2-digit values that exceed maxInteger (e.g. '35' -> '3.5' when max is 30)
  if (maxInteger !== undefined && cleaned.length === 2 && Number(cleaned) > maxInteger) {
    return `${cleaned[0]}.${cleaned.slice(1, 1 + maxDecimals)}`;
  }

  // Auto-insert decimal when exceeding integer digit count
  if (cleaned.length > intDigits) {
    if (allowExactTen && cleaned === '10') {
      return '10';
    }
    if (minAutoSplit !== undefined && cleaned.length === intDigits + 1) {
      const asNum = Number(cleaned);
      if (asNum < minAutoSplit) {
        return cleaned;
      }
    }
    const intPart = cleaned.slice(0, intDigits);
    const decPart = cleaned.slice(intDigits, intDigits + maxDecimals);
    return `${intPart}.${decPart}`;
  }

  return cleaned;
}

function formatIntegerOnly(raw: string, maxLen: number): string {
  return raw.replace(/\D/g, '').slice(0, maxLen);
}

export const AddMetricModal: React.FC<AddMetricModalProps> = ({
  student,
  latestMetric,
  editingMetric,
  onClose,
}) => {
  const { addMetricRecord, updateMetricRecord } = useHealth();
  const isEditing = Boolean(editingMetric);

  // Start empty when adding; prefill all values when editing an existing record
  const [date, setDate] = useState(
    editingMetric?.date || new Date().toISOString().split('T')[0]
  );
  const [weight, setWeight] = useState(editingMetric ? String(editingMetric.weight) : '');
  const [subcutaneousFat, setSubcutaneousFat] = useState(
    editingMetric ? String(editingMetric.subcutaneousFat) : ''
  );
  const [boneCalcium, setBoneCalcium] = useState(
    editingMetric ? String(editingMetric.boneCalcium) : ''
  );
  const [bodyWater, setBodyWater] = useState(
    editingMetric ? String(editingMetric.bodyWater) : ''
  );
  const [muscleMass, setMuscleMass] = useState(
    editingMetric ? String(editingMetric.muscleMass) : ''
  );
  const bodyType: BodyTypeClassification =
    editingMetric?.bodyType || latestMetric?.bodyType || 'Tiêu chuẩn';
  const [bmr, setBmr] = useState(editingMetric ? String(editingMetric.bmr) : '');
  const [biologicalAge, setBiologicalAge] = useState(
    editingMetric ? String(editingMetric.biologicalAge) : ''
  );
  const [visceralFat, setVisceralFat] = useState(
    editingMetric ? String(editingMetric.visceralFat) : ''
  );
  const [abdomen, setAbdomen] = useState(
    editingMetric?.abdomen !== undefined ? String(editingMetric.abdomen) : ''
  );
  const [waist, setWaist] = useState(editingMetric ? String(editingMetric.waist) : '');
  const [thigh, setThigh] = useState(
    editingMetric?.thigh !== undefined ? String(editingMetric.thigh) : ''
  );
  const [notes, setNotes] = useState(editingMetric?.notes || '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const subcutaneousFatRef = useRef<HTMLInputElement>(null);
  const boneCalciumRef = useRef<HTMLInputElement>(null);
  const bodyWaterRef = useRef<HTMLInputElement>(null);
  const muscleMassRef = useRef<HTMLInputElement>(null);
  const bmrRef = useRef<HTMLInputElement>(null);
  const biologicalAgeRef = useRef<HTMLInputElement>(null);
  const visceralFatRef = useRef<HTMLInputElement>(null);
  const abdomenRef = useRef<HTMLInputElement>(null);
  const waistRef = useRef<HTMLInputElement>(null);
  const thighRef = useRef<HTMLInputElement>(null);
  const notesRef = useRef<HTMLInputElement>(null);

  const handleEnterNext = (
    e: React.KeyboardEvent<HTMLInputElement>,
    nextRef: React.RefObject<HTMLInputElement | null>
  ) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      nextRef.current?.focus();
    }
  };

  const hasPreviewData = Boolean(weight && subcutaneousFat && muscleMass);

  // Real-time Preview Calculation (only shown when user starts entering values)
  const tempMetric: HealthMetricRecord = {
    id: 'temp',
    studentId: student.id,
    date,
    timestamp: Date.now(),
    weight: parseFloat(weight) || latestMetric?.weight || 65,
    subcutaneousFat: parseFloat(subcutaneousFat) || latestMetric?.subcutaneousFat || 20,
    boneCalcium: parseFloat(boneCalcium) || latestMetric?.boneCalcium || 3,
    bodyWater: parseFloat(bodyWater) || latestMetric?.bodyWater || 55,
    muscleMass: parseFloat(muscleMass) || latestMetric?.muscleMass || 32,
    bodyType,
    bmr: parseInt(bmr, 10) || latestMetric?.bmr || 1500,
    biologicalAge: parseInt(biologicalAge, 10) || latestMetric?.biologicalAge || student.age,
    visceralFat: parseFloat(visceralFat) || latestMetric?.visceralFat || 5,
    abdomen: abdomen.trim() ? parseFloat(abdomen) : latestMetric?.abdomen,
    waist: parseFloat(waist) || latestMetric?.waist || student.targetMetrics?.waistCm || 80,
    thigh: thigh.trim() ? parseFloat(thigh) : latestMetric?.thigh,
  };

  const scorePreview = hasPreviewData ? calculateHealthScore(student, tempMetric) : null;

  const clearFieldError = (field: string) => {
    if (errors[field]) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next[field];
        return next;
      });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const newErrors: Record<string, string> = {};

    const w = parseFloat(weight);
    if (isNaN(w) || w < 10 || w > 300) newErrors.weight = 'Từ 10 - 300 kg';

    const fat = parseFloat(subcutaneousFat);
    if (isNaN(fat) || fat < 1 || fat > 60) newErrors.subcutaneousFat = 'Từ 1.0 - 60.0%';

    const bone = parseFloat(boneCalcium);
    if (isNaN(bone) || bone < 0.5 || bone > 10) newErrors.boneCalcium = 'Từ 0.5 - 10.0';

    const water = parseFloat(bodyWater);
    if (isNaN(water) || water < 20 || water > 80) newErrors.bodyWater = 'Từ 20.0 - 80.0%';

    const muscle = parseFloat(muscleMass);
    if (isNaN(muscle) || muscle < 5 || muscle > 150) newErrors.muscleMass = 'Từ 5 - 150 kg';

    const b = parseInt(bmr, 10);
    if (isNaN(b) || b < 500 || b > 5000) newErrors.bmr = 'Từ 500 - 5000';

    const bioAge = parseInt(biologicalAge, 10);
    if (isNaN(bioAge) || bioAge < 1 || bioAge > 120) newErrors.biologicalAge = 'Từ 1 - 120';

    const visc = parseFloat(visceralFat);
    if (isNaN(visc) || visc < 1 || visc > 30) newErrors.visceralFat = 'Từ 1.0 - 30.0';

    const abd = abdomen.trim() ? parseFloat(abdomen) : undefined;
    if (abd !== undefined && (isNaN(abd) || abd < 20 || abd > 250)) {
      newErrors.abdomen = 'Từ 20 - 250 cm';
    }

    const wst = waist.trim() ? parseFloat(waist) : NaN;
    if ((isEditing || waist.trim() !== '') && (isNaN(wst) || wst < 20 || wst > 250)) {
      newErrors.waist = 'Từ 20 - 250 cm';
    }

    const thg = thigh.trim() ? parseFloat(thigh) : undefined;
    if (thg !== undefined && (isNaN(thg) || thg < 15 || thg > 150)) {
      newErrors.thigh = 'Từ 15 - 150 cm';
    }

    if (Object.keys(newErrors).length > 0) {
      setErrors(newErrors);
      return;
    }

    const resolvedWaist =
      !isNaN(wst) && wst >= 20
        ? wst
        : latestMetric?.waist ?? student.targetMetrics?.waistCm ?? 80.0;

    try {
      setIsSubmitting(true);
      const metricPayload = {
        studentId: student.id,
        date,
        weight: parseFloat(w.toFixed(2)),
        subcutaneousFat: parseFloat(fat.toFixed(1)),
        boneCalcium: parseFloat(bone.toFixed(1)),
        bodyWater: parseFloat(water.toFixed(1)),
        muscleMass: parseFloat(muscle.toFixed(2)),
        bodyType,
        bmr: b,
        biologicalAge: bioAge,
        visceralFat: parseFloat(visc.toFixed(1)),
        abdomen: abd !== undefined ? parseFloat(abd.toFixed(1)) : undefined,
        waist: parseFloat(resolvedWaist.toFixed(1)),
        thigh: thg !== undefined ? parseFloat(thg.toFixed(1)) : undefined,
        notes: notes.trim(),
      };

      if (editingMetric) {
        await updateMetricRecord({
          ...editingMetric,
          ...metricPayload,
        });
      } else {
        await addMetricRecord(metricPayload);
      }

      onClose();
    } catch (err: any) {
      setErrors({
        submit:
          err?.message ||
          'Không thể kết nối Cơ sở dữ liệu để lưu chỉ số cân đo. Vui lòng thử lại!',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const inputBase =
    'w-full px-2.5 py-2 border rounded-xl focus:ring-2 focus:ring-emerald-500 outline-hidden font-bold text-slate-900 placeholder:font-normal placeholder:text-slate-400 text-sm sm:text-xs tabular-nums';

  return (
    <div className="fixed inset-0 z-50 flex items-start sm:items-center justify-center bg-slate-900/60 backdrop-blur-xs p-2.5 sm:p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full min-w-0 p-3.5 sm:p-5 my-2 sm:my-6 max-h-[calc(100dvh-1rem)] overflow-y-auto overflow-x-hidden animate-in fade-in zoom-in-95 duration-150 border border-slate-100">
        {/* Compact Header */}
        <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-100">
          <div className="flex items-center space-x-2 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
              <Scale className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="font-extrabold text-slate-900 text-sm truncate">
                {isEditing ? 'Sửa Chỉ Số' : 'Nhập Chỉ Số'} · {student.fullName}
              </h3>
              <p className="text-[11px] text-slate-500 truncate">
                {isEditing
                  ? 'Chỉnh sửa lại các chỉ số bị nhập sai và lưu cập nhật'
                  : 'Nhập liền tự tách thập phân (vd: 347→34.7, 28→2.8)'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-100 shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="mt-3 space-y-3 text-xs">
          {/* Date + Live Score Pill in 1 slim row */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <label className="font-bold text-slate-600 whitespace-nowrap">Ngày đo</label>
              <input
                type="date"
                required
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="flex-1 min-w-0 px-2.5 py-1.5 border border-slate-200 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-hidden font-bold text-slate-800 text-xs"
              />
            </div>

            {scorePreview && (
              <div className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 font-extrabold text-[11px] shrink-0">
                <Sparkles className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                <span>{scorePreview.totalScore}/100</span>
              </div>
            )}
          </div>

          {/* Inline Warning Chips (only when triggered) */}
          {((visceralFat && tempMetric.visceralFat >= 10) ||
            (biologicalAge && tempMetric.biologicalAge - student.age >= 3)) && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {visceralFat && tempMetric.visceralFat >= 10 && (
                <span className="inline-flex items-center text-rose-700 font-bold bg-rose-50 px-2 py-0.5 rounded-lg border border-rose-200">
                  <AlertTriangle className="w-3 h-3 mr-1 shrink-0" />
                  Mỡ nội tạng ≥ 10
                </span>
              )}
              {biologicalAge && tempMetric.biologicalAge - student.age >= 3 && (
                <span className="inline-flex items-center text-amber-800 font-bold bg-amber-50 px-2 py-0.5 rounded-lg border border-amber-200">
                  <AlertTriangle className="w-3 h-3 mr-1 shrink-0" />
                  Lão hóa +{tempMetric.biologicalAge - student.age} tuổi
                </span>
              )}
            </div>
          )}

          {/* Compact 2-column Grid (works cleanly on mobile & desktop) */}
          <div className="grid grid-cols-2 gap-2.5">
            {/* Cân nặng */}
            <div>
              <label className="block font-bold text-slate-700 mb-1 text-[11px]">
                Cân nặng (kg)
              </label>
              <input
                type="text"
                inputMode="decimal"
                enterKeyHint="next"
                autoFocus
                required
                placeholder={latestMetric ? `Trước: ${latestMetric.weight}` : 'vd: 62.5'}
                value={weight}
                onKeyDown={(e) => handleEnterNext(e, subcutaneousFatRef)}
                onChange={(e) => {
                  clearFieldError('weight');
                  setWeight(
                    formatSmartDecimal(e.target.value, weight, {
                      intDigits: 2,
                      maxDecimals: 2,
                      minAutoSplit: 200,
                    })
                  );
                }}
                className={`${inputBase} ${
                  errors.weight ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                }`}
              />
              {errors.weight && <p className="text-rose-500 text-[10px] mt-0.5">{errors.weight}</p>}
            </div>

            {/* Mỡ dưới da */}
            <div>
              <label className="block font-bold text-slate-700 mb-1 text-[11px]">
                Mỡ dưới da (%)
              </label>
              <input
                ref={subcutaneousFatRef}
                type="text"
                inputMode="decimal"
                enterKeyHint="next"
                required
                placeholder={latestMetric ? `Trước: ${latestMetric.subcutaneousFat}` : 'vd: 24.5'}
                value={subcutaneousFat}
                onKeyDown={(e) => handleEnterNext(e, boneCalciumRef)}
                onChange={(e) => {
                  clearFieldError('subcutaneousFat');
                  setSubcutaneousFat(
                    formatSmartDecimal(e.target.value, subcutaneousFat, {
                      intDigits: 2,
                      maxDecimals: 1,
                    })
                  );
                }}
                className={`${inputBase} ${
                  errors.subcutaneousFat ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                }`}
              />
              {errors.subcutaneousFat && (
                <p className="text-rose-500 text-[10px] mt-0.5">{errors.subcutaneousFat}</p>
              )}
            </div>

            {/* Canxi xương */}
            <div>
              <label className="block font-bold text-slate-700 mb-1 text-[11px]">
                Canxi xương
              </label>
              <input
                ref={boneCalciumRef}
                type="text"
                inputMode="decimal"
                enterKeyHint="next"
                required
                placeholder={latestMetric ? `Trước: ${latestMetric.boneCalcium}` : 'vd: 2.8'}
                value={boneCalcium}
                onKeyDown={(e) => handleEnterNext(e, bodyWaterRef)}
                onChange={(e) => {
                  clearFieldError('boneCalcium');
                  setBoneCalcium(
                    formatSmartDecimal(e.target.value, boneCalcium, {
                      intDigits: 1,
                      maxDecimals: 1,
                      allowExactTen: true,
                    })
                  );
                }}
                className={`${inputBase} ${
                  errors.boneCalcium ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                }`}
              />
              {errors.boneCalcium && (
                <p className="text-rose-500 text-[10px] mt-0.5">{errors.boneCalcium}</p>
              )}
            </div>

            {/* Lượng nước */}
            <div>
              <label className="block font-bold text-slate-700 mb-1 text-[11px]">
                Lượng nước (%)
              </label>
              <input
                ref={bodyWaterRef}
                type="text"
                inputMode="decimal"
                enterKeyHint="next"
                required
                placeholder={latestMetric ? `Trước: ${latestMetric.bodyWater}` : 'vd: 55.2'}
                value={bodyWater}
                onKeyDown={(e) => handleEnterNext(e, muscleMassRef)}
                onChange={(e) => {
                  clearFieldError('bodyWater');
                  setBodyWater(
                    formatSmartDecimal(e.target.value, bodyWater, {
                      intDigits: 2,
                      maxDecimals: 1,
                    })
                  );
                }}
                className={`${inputBase} ${
                  errors.bodyWater ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                }`}
              />
              {errors.bodyWater && (
                <p className="text-rose-500 text-[10px] mt-0.5">{errors.bodyWater}</p>
              )}
            </div>

            {/* Trọng lượng cơ bắp */}
            <div>
              <label className="block font-bold text-slate-700 mb-1 text-[11px]">
                Cơ bắp (kg)
              </label>
              <input
                ref={muscleMassRef}
                type="text"
                inputMode="decimal"
                enterKeyHint="next"
                required
                placeholder={latestMetric ? `Trước: ${latestMetric.muscleMass}` : 'vd: 32.5'}
                value={muscleMass}
                onKeyDown={(e) => handleEnterNext(e, bmrRef)}
                onChange={(e) => {
                  clearFieldError('muscleMass');
                  setMuscleMass(
                    formatSmartDecimal(e.target.value, muscleMass, {
                      intDigits: 2,
                      maxDecimals: 2,
                    })
                  );
                }}
                className={`${inputBase} ${
                  errors.muscleMass ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                }`}
              />
              {errors.muscleMass && (
                <p className="text-rose-500 text-[10px] mt-0.5">{errors.muscleMass}</p>
              )}
            </div>

            {/* BMR */}
            <div>
              <label className="block font-bold text-slate-700 mb-1 text-[11px]">
                BMR (Kcal)
              </label>
              <input
                ref={bmrRef}
                type="text"
                inputMode="numeric"
                enterKeyHint="next"
                required
                placeholder={latestMetric ? `Trước: ${latestMetric.bmr}` : 'vd: 1450'}
                value={bmr}
                onKeyDown={(e) => handleEnterNext(e, biologicalAgeRef)}
                onChange={(e) => {
                  clearFieldError('bmr');
                  setBmr(formatIntegerOnly(e.target.value, 4));
                }}
                className={`${inputBase} ${
                  errors.bmr ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                }`}
              />
              {errors.bmr && <p className="text-rose-500 text-[10px] mt-0.5">{errors.bmr}</p>}
            </div>

            {/* Tuổi sinh học */}
            <div>
              <label className="block font-bold text-slate-700 mb-1 text-[11px]">
                Tuổi sinh học
              </label>
              <input
                ref={biologicalAgeRef}
                type="text"
                inputMode="numeric"
                enterKeyHint="next"
                required
                placeholder={
                  latestMetric ? `Trước: ${latestMetric.biologicalAge}` : `Tuổi thật: ${student.age}`
                }
                value={biologicalAge}
                onKeyDown={(e) => handleEnterNext(e, visceralFatRef)}
                onChange={(e) => {
                  clearFieldError('biologicalAge');
                  setBiologicalAge(formatIntegerOnly(e.target.value, 3));
                }}
                className={`${inputBase} ${
                  errors.biologicalAge ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                }`}
              />
              {errors.biologicalAge && (
                <p className="text-rose-500 text-[10px] mt-0.5">{errors.biologicalAge}</p>
              )}
            </div>

            {/* Mỡ nội tạng */}
            <div>
              <label className="block font-bold text-slate-700 mb-1 text-[11px]">
                Mỡ nội tạng (1 - 30)
              </label>
              <input
                ref={visceralFatRef}
                type="text"
                inputMode="decimal"
                enterKeyHint="next"
                required
                placeholder={latestMetric ? `Trước: ${latestMetric.visceralFat}` : 'vd: 12.5'}
                value={visceralFat}
                onKeyDown={(e) => handleEnterNext(e, abdomenRef)}
                onChange={(e) => {
                  clearFieldError('visceralFat');
                  setVisceralFat(
                    formatSmartDecimal(e.target.value, visceralFat, {
                      intDigits: 2,
                      maxDecimals: 1,
                      maxInteger: 30,
                    })
                  );
                }}
                className={`${inputBase} ${
                  errors.visceralFat ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                }`}
              />
              {errors.visceralFat && (
                <p className="text-rose-500 text-[10px] mt-0.5">{errors.visceralFat}</p>
              )}
            </div>
          </div>

          {/* Số đo 3 vòng: Bụng - Eo - Đùi (cm) */}
          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/80 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-700 text-[11px]">
                Số đo 3 vòng (cm)
              </span>
              <span className="text-[10px] text-slate-400 font-medium">
                Bụng - Eo - Đùi
              </span>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block font-semibold text-slate-600 mb-1 text-[10px]">
                  Vòng bụng
                </label>
                <input
                  ref={abdomenRef}
                  type="text"
                  inputMode="decimal"
                  enterKeyHint="next"
                  placeholder={
                    latestMetric?.abdomen !== undefined
                      ? `Trước: ${latestMetric.abdomen}`
                      : student.targetMetrics?.abdomenCm
                      ? `Hồ sơ: ${student.targetMetrics.abdomenCm}`
                      : 'vd: 86'
                  }
                  value={abdomen}
                  onKeyDown={(e) => handleEnterNext(e, waistRef)}
                  onChange={(e) => {
                    clearFieldError('abdomen');
                    setAbdomen(
                      formatSmartDecimal(e.target.value, abdomen, {
                        intDigits: 2,
                        maxDecimals: 1,
                        minAutoSplit: 200,
                      })
                    );
                  }}
                  className={`${inputBase} bg-white ${
                    errors.abdomen ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                  }`}
                />
                {errors.abdomen && (
                  <p className="text-rose-500 text-[10px] mt-0.5">{errors.abdomen}</p>
                )}
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1 text-[10px]">
                  Vòng eo
                </label>
                <input
                  ref={waistRef}
                  type="text"
                  inputMode="decimal"
                  enterKeyHint="next"
                  placeholder={
                    latestMetric?.waist
                      ? `Trước: ${latestMetric.waist}`
                      : student.targetMetrics?.waistCm
                      ? `Hồ sơ: ${student.targetMetrics.waistCm}`
                      : 'vd: 74'
                  }
                  value={waist}
                  onKeyDown={(e) => handleEnterNext(e, thighRef)}
                  onChange={(e) => {
                    clearFieldError('waist');
                    setWaist(
                      formatSmartDecimal(e.target.value, waist, {
                        intDigits: 2,
                        maxDecimals: 1,
                        minAutoSplit: 200,
                      })
                    );
                  }}
                  className={`${inputBase} bg-white ${
                    errors.waist ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                  }`}
                />
                {errors.waist && (
                  <p className="text-rose-500 text-[10px] mt-0.5">{errors.waist}</p>
                )}
              </div>

              <div>
                <label className="block font-semibold text-slate-600 mb-1 text-[10px]">
                  Vòng đùi
                </label>
                <input
                  ref={thighRef}
                  type="text"
                  inputMode="decimal"
                  enterKeyHint="next"
                  placeholder={
                    latestMetric?.thigh !== undefined
                      ? `Trước: ${latestMetric.thigh}`
                      : student.targetMetrics?.thighCm
                      ? `Hồ sơ: ${student.targetMetrics.thighCm}`
                      : 'vd: 54'
                  }
                  value={thigh}
                  onKeyDown={(e) => handleEnterNext(e, notesRef)}
                  onChange={(e) => {
                    clearFieldError('thigh');
                    setThigh(
                      formatSmartDecimal(e.target.value, thigh, {
                        intDigits: 2,
                        maxDecimals: 1,
                        minAutoSplit: 150,
                      })
                    );
                  }}
                  className={`${inputBase} bg-white ${
                    errors.thigh ? 'border-rose-400 bg-rose-50' : 'border-slate-200'
                  }`}
                />
                {errors.thigh && (
                  <p className="text-rose-500 text-[10px] mt-0.5">{errors.thigh}</p>
                )}
              </div>
            </div>
          </div>

          {/* Compact 1-line Notes */}
          <input
            ref={notesRef}
            type="text"
            enterKeyHint="done"
            placeholder="Ghi chú nhanh (không bắt buộc)..."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full px-3 py-2 border border-slate-200 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-hidden text-xs"
          />

          {errors.submit && (
            <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
              {errors.submit}
            </div>
          )}

          {/* Compact Actions */}
          <div className="pt-2 border-t border-slate-100 flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 py-2.5 border border-slate-200 rounded-xl font-bold text-slate-600 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              Hủy
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="flex-[2] py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold transition-colors shadow-xs cursor-pointer disabled:opacity-50"
            >
              {isSubmitting
                ? 'Đang lưu...'
                : isEditing
                ? 'Lưu Thay Đổi'
                : 'Lưu Chỉ Số'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
