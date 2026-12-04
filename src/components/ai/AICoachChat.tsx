/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from 'react';
import { AIChatMessage, StudentProfile } from '../../types/health';
import { useHealth } from '../../context/HealthContext';
import { apiUrl } from '../../utils/api';
import {
  Sparkles,
  Send,
  Loader2,
  Trash2,
  AlertCircle,
  MessageSquare,
  User,
  Bot,
} from 'lucide-react';

interface AICoachChatProps {
  student: StudentProfile;
  mode: 'trainer' | 'student';
  fullHeight?: boolean;
}

function formatModelLabel(modelName?: string): string {
  if (!modelName) return 'Gemini AI';
  if (modelName.includes('4-hydrogen')) return 'Gemini 4 Hydrogen';
  if (modelName.includes('3.1-flash-lite')) return 'Gemini 3.1 Flash Lite';
  return modelName;
}

function renderSafeMarkdown(text: string): React.ReactNode {
  if (!text) return null;
  const lines = text.split('\n');
  return lines.map((line, lineIdx) => {
    const parts = line.split(/(\*\*[^*]+\*\*)/g);
    const rendered = parts.map((part, pIdx) => {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        return (
          <strong key={pIdx} className="font-bold text-slate-900">
            {part.slice(2, -2)}
          </strong>
        );
      }
      return <React.Fragment key={pIdx}>{part}</React.Fragment>;
    });

    if (line.trim() === '') {
      return <div key={lineIdx} className="h-1.5" />;
    }
    return (
      <div key={lineIdx} className="leading-relaxed">
        {rendered}
      </div>
    );
  });
}

const TRAINER_PROMPTS = [
  'Phân tích chỉ số mới nhất và đề xuất trọng tâm huấn luyện tuần này',
  'Mỡ nội tạng & tuổi sinh học của học viên cần can thiệp ra sao?',
  'Nếu học viên bị chững cân, nên điều chỉnh Calo hay bài tập?',
  'Viết tin nhắn ngắn gọn khích lệ học viên dựa trên tiến độ gần nhất',
];

const STUDENT_PROMPTS = [
  'Giải thích dễ hiểu 10 chỉ số cân đo mới nhất của tôi',
  'Tối nay tôi nên ăn gì để đủ đạm mà không vượt hạn mức Calo?',
  'Buổi chiều hay thèm đồ ngọt thì nên chọn món ăn phụ nào?',
  'Gợi ý bài tập 30 phút tại nhà phù hợp thể trạng hiện tại của tôi',
];

export const AICoachChat: React.FC<AICoachChatProps> = ({
  student,
  mode,
  fullHeight = false,
}) => {
  const { currentUser } = useHealth();
  const [messages, setMessages] = useState<AIChatMessage[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const quickPrompts = mode === 'student' ? STUDENT_PROMPTS : TRAINER_PROMPTS;

  useEffect(() => {
    let active = true;
    setLoadingHistory(true);
    setError(null);
    fetch(apiUrl(`/api/ai/chat/${student.id}`))
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (active && Array.isArray(data)) {
          setMessages(data);
        }
      })
      .catch(() => {
        if (active) setMessages([]);
      })
      .finally(() => {
        if (active) setLoadingHistory(false);
      });
    return () => {
      active = false;
    };
  }, [student.id]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages.length, streaming]);

  const sendMessage = async (textToSend: string) => {
    const cleanText = textToSend.trim();
    if (!cleanText || streaming) return;

    setError(null);
    setInput('');
    setStreaming(true);

    const authorRole = currentUser?.role || (mode === 'student' ? 'student' : 'trainer');
    const tempUserId = `temp-u-${Date.now()}`;
    const tempModelId = `temp-m-${Date.now()}`;

    setMessages((prev) => [
      ...prev,
      {
        id: tempUserId,
        studentId: student.id,
        senderRole: 'user',
        authorRole,
        content: cleanText,
        createdAt: new Date().toISOString(),
      },
      {
        id: tempModelId,
        studentId: student.id,
        senderRole: 'model',
        authorRole,
        content: '',
        createdAt: new Date().toISOString(),
      },
    ]);

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (currentUser?.username) {
        headers['x-auth-username'] = currentUser.username;
      }

      const res = await fetch(apiUrl('/api/ai/chat'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          studentId: student.id,
          message: cleanText,
          authorRole,
        }),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || 'Không thể kết nối Trợ lý AI lúc này.');
      }

      const contentType = res.headers.get('content-type') || '';
      if (!res.body || !contentType.includes('text/event-stream')) {
        const fallbackData = await res.json().catch(() => null);
        throw new Error(fallbackData?.error || 'Phản hồi luồng AI không hợp lệ.');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let activeModelName: string | undefined;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const events = buffer.split('\n\n');
        buffer = events.pop() || '';

        for (const rawEvent of events) {
          const dataLine = rawEvent
            .split('\n')
            .find((l) => l.startsWith('data: '));
          if (!dataLine) continue;

          try {
            const evt = JSON.parse(dataLine.slice(6));
            if (evt.type === 'meta' && evt.modelName) {
              activeModelName = evt.modelName;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === tempModelId ? { ...m, modelName: activeModelName } : m
                )
              );
            } else if (evt.type === 'chunk' && typeof evt.text === 'string') {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === tempModelId
                    ? { ...m, content: m.content + evt.text, modelName: activeModelName }
                    : m
                )
              );
            } else if (evt.type === 'done') {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === tempModelId
                    ? {
                        ...m,
                        id: evt.messageId || tempModelId,
                        modelName: evt.modelName || activeModelName,
                      }
                    : m
                )
              );
            } else if (evt.type === 'error') {
              throw new Error(evt.error || 'Lỗi khi nhận phản hồi AI.');
            }
          } catch (parseErr) {
            if (parseErr instanceof Error && parseErr.message !== 'Unexpected end of JSON input') {
              throw parseErr;
            }
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể gửi câu hỏi tới AI.';
      setError(msg);
      // Remove empty placeholder assistant bubble on error
      setMessages((prev) => prev.filter((m) => !(m.id === tempModelId && !m.content)));
    } finally {
      setStreaming(false);
    }
  };

  const handleClearChat = async () => {
    if (streaming) return;
    setError(null);
    const res = await fetch(apiUrl(`/api/ai/chat/${student.id}`), {
      method: 'DELETE',
    }).catch(() => null);
    if (res && res.ok) {
      setMessages([]);
    }
  };

  return (
    <div
      className={`bg-white rounded-2xl border border-slate-200 shadow-2xs flex flex-col overflow-hidden ${
        fullHeight ? 'flex-1 min-h-0' : ''
      }`}
    >
      {/* Header */}
      <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="p-1.5 rounded-xl bg-emerald-100 text-emerald-700 shrink-0">
            <MessageSquare className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h4 className="font-extrabold text-slate-900 text-xs sm:text-sm truncate">
              Trợ Lý AI Theo Hồ Sơ: {student.fullName}
            </h4>
            <p className="text-[11px] text-slate-500 truncate">
              Tự động nạp 5 lần cân đo gần nhất, hạn mức Calo/Macro &amp; cảnh báo bất thường
            </p>
          </div>
        </div>

        {messages.length > 0 && (
          <button
            type="button"
            onClick={handleClearChat}
            disabled={streaming}
            className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-slate-500 hover:text-rose-600 hover:bg-rose-50 inline-flex items-center gap-1 transition-colors cursor-pointer shrink-0"
            title="Xóa lịch sử hội thoại"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Xóa lịch sử</span>
          </button>
        )}
      </div>

      {/* Messages Area */}
      <div
        className={`p-3.5 sm:p-4 space-y-3 overflow-y-auto bg-slate-50/40 ${
          fullHeight ? 'flex-1 min-h-0' : 'h-[360px] sm:h-[420px]'
        }`}
      >
        {loadingHistory ? (
          <div className="h-full flex items-center justify-center text-xs text-slate-400 gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Đang tải lịch sử hội thoại...</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-3 space-y-4">
            <div className="p-3 rounded-2xl bg-emerald-100 text-emerald-700">
              <Sparkles className="w-6 h-6" />
            </div>
            <div>
              <h5 className="font-extrabold text-slate-900 text-sm">
                Hỏi đáp trực tiếp với Trợ lý AI FitTrack
              </h5>
              <p className="text-xs text-slate-500 mt-1 max-w-md">
                Mọi câu trả lời đều bám sát chỉ số BIA thực tế, mục tiêu Calo và lịch sử tiến trình của{' '}
                <strong>{student.fullName}</strong>.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 w-full max-w-2xl">
              {quickPrompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => sendMessage(prompt)}
                  className="text-left p-2.5 rounded-xl bg-white hover:bg-emerald-50 border border-slate-200 hover:border-emerald-300 text-[11px] font-medium text-slate-700 transition-colors cursor-pointer"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m) => {
            const isUser = m.senderRole === 'user';
            return (
              <div
                key={m.id}
                className={`flex items-start gap-2.5 ${isUser ? 'justify-end' : 'justify-start'}`}
              >
                {!isUser && (
                  <div className="p-1.5 rounded-xl bg-emerald-600 text-white shrink-0 mt-0.5">
                    <Bot className="w-3.5 h-3.5" />
                  </div>
                )}

                <div
                  className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-xs ${
                    isUser
                      ? 'bg-emerald-700 text-white rounded-tr-sm'
                      : 'bg-white border border-slate-200 text-slate-700 rounded-tl-sm shadow-2xs'
                  }`}
                >
                  {isUser ? (
                    <div className="whitespace-pre-wrap leading-relaxed">{m.content}</div>
                  ) : m.content ? (
                    <div className="space-y-1">{renderSafeMarkdown(m.content)}</div>
                  ) : (
                    <div className="flex items-center gap-1.5 text-slate-400">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
                      <span>Đang tổng hợp dữ liệu...</span>
                    </div>
                  )}

                  {!isUser && m.modelName && m.content && (
                    <div className="mt-2 pt-1.5 border-t border-slate-100 text-[10px] text-slate-400 flex items-center gap-1">
                      <Sparkles className="w-2.5 h-2.5 text-emerald-500" />
                      <span>{formatModelLabel(m.modelName)}</span>
                    </div>
                  )}
                </div>

                {isUser && (
                  <div className="p-1.5 rounded-xl bg-slate-200 text-slate-700 shrink-0 mt-0.5">
                    <User className="w-3.5 h-3.5" />
                  </div>
                )}
              </div>
            );
          })
        )}
        <div ref={bottomRef} />
      </div>

      {/* Quick chips when conversation already exists */}
      {messages.length > 0 && (
        <div className="px-4 py-2 bg-white border-t border-slate-100 flex gap-1.5 overflow-x-auto">
          {quickPrompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              disabled={streaming}
              onClick={() => sendMessage(prompt)}
              className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-emerald-50 hover:text-emerald-800 text-[10px] font-semibold text-slate-600 whitespace-nowrap transition-colors cursor-pointer disabled:opacity-50"
            >
              {prompt}
            </button>
          ))}
        </div>
      )}

      {error && (
        <div className="mx-4 mb-2 p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Composer */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void sendMessage(input);
        }}
        className="p-3 bg-white border-t border-slate-200 flex items-center gap-2"
      >
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={streaming}
          placeholder="Nhập câu hỏi về dinh dưỡng, tập luyện hoặc chỉ số của học viên..."
          className="flex-1 rounded-xl border border-slate-200 px-3.5 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-emerald-500 disabled:bg-slate-50"
        />
        <button
          type="submit"
          disabled={streaming || !input.trim()}
          className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
        >
          {streaming ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          <span className="hidden sm:inline">Gửi</span>
        </button>
      </form>
    </div>
  );
};
