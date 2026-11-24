import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { io, Socket } from "socket.io-client";
import { QRCodeSVG } from "qrcode.react";
import { VocabularySelector, VocabularyCatalogue } from "./VocabularySelector";
import { STUDENT_NAME_MAX_LENGTH, getStudentNameLength, normalizeStudentName, validateStudentName } from "../../shared/student-name.js";
import "./styles.css";

type QuizSummary = {
  id: string;
  title: string;
  date: string;
  questionCount: number;
  defaultTimeLimitSec: number;
  file: string;
};

type QuizQuestion = {
  prompt: string;
  options: string[];
  answerIndex: number;
  explanation?: string;
  timeLimitSec?: number;
};

type QuizDetail = Omit<QuizSummary, "questionCount" | "file"> & {
  questions: QuizQuestion[];
};

type Snapshot = {
  roomCode: string;
  status: "waiting" | "question" | "results" | "finished";
  quiz: { id: string; title: string; date: string; questionCount: number };
  currentQuestionIndex: number;
  timeRemainingMs: number;
  questionTimeLimitMs: number;
  autoRevealRemainingMs: number;
  autoRevealDelayMs: number;
  question: null | {
    prompt: string;
    options: string[];
    answerIndex: number | null;
    explanation: string;
  };
  students: Array<{ id: string; name: string; connected: boolean; totalScore: number; answeredCurrent: boolean }>;
  ranking: Array<{ id: string; name: string; rank: number; totalScore: number; correctCount: number; avgResponseMs: number }>;
  stats: null | { optionCounts: number[]; answered: number; unanswered: number; correct: number };
  questionResults?: Array<{ id: string; name: string; selectedIndex: number | null; outcome: "correct" | "wrong" | "unanswered" }>;
  teacherMessages?: Array<{ id: string; targetStudentId: string; targetName: string; text: string; sentAt: number; seenAt: number | null }>;
  wrongAnswers?: Array<{
    questionIndex: number;
    prompt: string;
    options: string[];
    selectedIndex: number | null;
    correctIndex: number;
    explanation: string;
  }>;
  me?: null | { id: string; name: string; totalScore: number; selectedIndex: number | null; answeredCurrent: boolean; reportedStudentId: string | null };
  hostToken?: string;
  reports?: Array<{ reporterName: string; targetName: string; reason: string; reportedAt: number }>;
};

type NetworkInfo = {
  local: string;
  lan: string[];
};

type HistorySession = {
  id: string;
  room_code: string;
  quiz_title: string;
  quiz_date: string;
  status: Snapshot["status"];
  total_questions: number;
  created_at: string;
  finished_at: string | null;
  summary: Array<{ studentName: string; totalScore: number }>;
};

type HistoryDetail = Omit<HistorySession, "summary"> & {
  responses: Array<{
    studentName: string;
    questionIndex: number;
    prompt: string;
    options?: string[];
    selectedIndex: number | "";
    selectedText: string;
    correctIndex: number;
    correctText?: string;
    isCorrect: boolean;
    responseMs: number | "";
    score: number;
  }>;
  summary: Array<{
    rank: number;
    studentName: string;
    totalScore: number;
    correctCount: number;
    totalQuestions: number;
    accuracy: string;
    avgResponseMs: number;
  }>;
};

const reportReasons = [
  "干擾課堂",
  "使用不當名稱或言語",
  "冒用他人姓名",
  "作弊或影響作答公平",
  "其他需要老師協助的情況"
];

const socket: Socket = io();
const hostStorageKey = "classroom-live-quiz-host";
const studentStorageKey = "classroom-live-quiz-student";
const teacherAuthStorageKey = "classroom-live-quiz-teacher-auth";

// 題庫勾選清單分組：先依時態／文法主題分群，群內再依難度（簡單→混合→困難）排序。
// 題目標題的分隔符號不一致（有的用 -，有的用全形｜），所以一律用關鍵字比對，不依賴分隔符號。
type QuizTopic = { key: string; label: string; order: number };

const quizTopicRules: { match: (text: string) => boolean; topic: QuizTopic }[] = [
  { match: (t) => t.includes("單字"), topic: { key: "exam-vocabulary", label: "單字", order: 10 } },
  { match: (t) => t.includes("基礎練習"), topic: { key: "basic-practice", label: "基礎練習", order: 9 } },
  { match: (t) => t.includes("主格") || t.includes("受格") || t.includes("所有格"), topic: { key: "pronoun", label: "代名詞與格", order: 1 } },
  { match: (t) => /there/i.test(t), topic: { key: "there", label: "There is / There are", order: 2 } },
  { match: (t) => t.includes("介系詞"), topic: { key: "preposition", label: "介系詞", order: 3 } },
  { match: (t) => t.includes("現在進行"), topic: { key: "present-progressive", label: "現在進行式", order: 4 } },
  { match: (t) => t.includes("現在簡單"), topic: { key: "present-simple", label: "現在簡單式", order: 5 } },
  { match: (t) => t.includes("現在完成式"), topic: { key: "present-perfect", label: "現在完成式", order: 6 } },
  { match: (t) => t.includes("過去"), topic: { key: "past", label: "過去式", order: 7 } },
  { match: (t) => t.includes("未來"), topic: { key: "future", label: "未來式", order: 8 } },
];
const quizOtherTopic: QuizTopic = { key: "other", label: "其他", order: 99 };

function quizTopic(quiz: QuizSummary): QuizTopic {
  const text = `${quiz.title} ${quiz.file}`;
  for (const rule of quizTopicRules) {
    if (rule.match(text)) return rule.topic;
  }
  return quizOtherTopic;
}

function quizDifficulty(quiz: QuizSummary): { label: string; order: number } {
  const text = `${quiz.title} ${quiz.file}`;
  // 先判斷困難／簡單；「混合版」只在沒有困難/簡單時才當作難度（避免把「困難版-混合版」誤判）。
  if (text.includes("困難")) return { label: "困難版", order: 3 };
  if (text.includes("簡單")) return { label: "簡單版", order: 1 };
  if (text.includes("混合")) return { label: "混合版", order: 2 };
  return { label: "", order: 2 };
}

// 把標題整理成精簡的選項文字：去掉日期、開頭的「國小版」、以及難度標記（難度另外標示）。
function quizShortLabel(quiz: QuizSummary): string {
  let label = quiz.title
    .replace(/[-｜|]?\d{4}-\d{2}-\d{2}\s*$/, "")
    .replace(/^國小版[-｜|]?/, "")
    .replace(/(困難版|簡單版|混合版|基礎練習)[-｜|]?/, "")
    .trim();
  return label || quiz.title;
}

function groupQuizzes(quizzes: QuizSummary[]) {
  const groups = new Map<string, { topic: QuizTopic; items: QuizSummary[] }>();
  for (const quiz of quizzes) {
    const topic = quizTopic(quiz);
    const group = groups.get(topic.key) || { topic, items: [] };
    group.items.push(quiz);
    groups.set(topic.key, group);
  }
  const result = Array.from(groups.values()).sort((a, b) => a.topic.order - b.topic.order);
  for (const group of result) {
    group.items.sort((a, b) => {
      const byDifficulty = quizDifficulty(a).order - quizDifficulty(b).order;
      if (byDifficulty !== 0) return byDifficulty;
      return b.date.localeCompare(a.date);
    });
  }
  return result;
}

function App() {
  const path = window.location.pathname;
  if (path.startsWith("/host-teacher-panel")) return <HostPage />;
  if (path.startsWith("/display/")) return <DisplayPage roomCode={path.split("/").filter(Boolean)[1] || ""} />;
  if (path.startsWith("/join")) return <JoinPage />;
  return <HomePage />;
}

function HomePage() {
  return (
    <main className="center-page">
      <section className="panel narrow">
        <h1>課堂即時問答</h1>
        <p>老師請進入隱藏控制頁建立房間，學生使用老師分享的連結加入。</p>
        <a className="primary-link" href="/host-teacher-panel">進入老師控制頁</a>
      </section>
    </main>
  );
}

function HostPage() {
  const [quizzes, setQuizzes] = useState<QuizSummary[]>([]);
  const [selectedQuizIds, setSelectedQuizIds] = useState<string[]>([]);
  const [vocabularyLessons, setVocabularyLessons] = useState<number[]>([]);
  const [vocabularyCatalogue, setVocabularyCatalogue] = useState<VocabularyCatalogue | null>(null);
  const [creatingRoom, setCreatingRoom] = useState(false);
  const previewRequest = useRef(0);
  const [questionCount, setQuestionCount] = useState("10");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [networkInfo, setNetworkInfo] = useState<NetworkInfo | null>(null);
  const [history, setHistory] = useState<{ enabled: boolean; sessions: HistorySession[] }>({ enabled: false, sessions: [] });
  const [historyDetails, setHistoryDetails] = useState<Record<string, HistoryDetail>>({});
  const [selectedHistoryIds, setSelectedHistoryIds] = useState<string[]>([]);
  const [savedHost, setSavedHost] = useState<{ roomCode: string; hostToken: string; quizTitle?: string } | null>(null);
  const [resumeMessage, setResumeMessage] = useState("");
  const [message, setMessage] = useState("");
  const [previewQuiz, setPreviewQuiz] = useState<QuizDetail | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewMessage, setPreviewMessage] = useState("");
  const [authReady, setAuthReady] = useState(false);
  const [authenticated, setAuthenticated] = useState(() => localStorage.getItem(teacherAuthStorageKey) === "ok");
  const [passwordRequired, setPasswordRequired] = useState(false);
  const [password, setPassword] = useState("");
  const [authMessage, setAuthMessage] = useState("");

  useEffect(() => {
    fetch("/api/auth/status")
      .then((response) => response.json())
      .then((data) => {
        const required = Boolean(data.teacherPasswordRequired);
        setPasswordRequired(required);
        if (!required || localStorage.getItem(teacherAuthStorageKey) === "ok") {
          setAuthenticated(true);
        }
        setAuthReady(true);
      })
      .catch(() => setAuthReady(true));

    fetch("/api/quizzes")
      .then((response) => response.json())
      .then((data) => {
        setQuizzes(data.quizzes || []);
        setSelectedQuizIds(data.quizzes?.[0]?.id ? [data.quizzes[0].id] : []);
      })
      .catch((error) => setMessage(error.message));

    fetch("/api/network-info")
      .then((response) => response.json())
      .then(setNetworkInfo)
      .catch(() => undefined);

    fetchHistory(setHistory);

    const saved = readJson<{ roomCode: string; hostToken: string; quizTitle?: string }>(hostStorageKey);
    if (saved?.roomCode && saved?.hostToken) {
      setSavedHost(saved);
    }

    const handleHostUpdate = (nextSnapshot: Snapshot) => {
      const saved = readJson<{ roomCode: string; hostToken: string }>(hostStorageKey);
      if (saved?.roomCode && saved?.hostToken) {
        if (saved.roomCode === nextSnapshot.roomCode && saved.hostToken === nextSnapshot.hostToken) {
          setSnapshot(nextSnapshot);
        }
        return;
      }

      setSnapshot((current) => {
        if (current?.roomCode === nextSnapshot.roomCode && current.hostToken === nextSnapshot.hostToken) {
          return nextSnapshot;
        }
        return current;
      });
    };

    socket.on("host:update", handleHostUpdate);
    return () => {
      socket.off("host:update", handleHostUpdate);
    };
  }, []);

  useEffect(() => {
    const resumeHostSession = () => {
      const currentHost = snapshot?.roomCode && snapshot.hostToken
        ? { roomCode: snapshot.roomCode, hostToken: snapshot.hostToken }
        : readJson<{ roomCode: string; hostToken: string }>(hostStorageKey);

      if (!currentHost?.roomCode || !currentHost.hostToken) return;

      socket.emit("host:resume", currentHost, (reply: SocketReply) => {
        if (reply.ok && reply.snapshot) {
          setSnapshot(reply.snapshot);
          setSavedHost(null);
        }
      });
    };

    socket.on("connect", resumeHostSession);
    window.addEventListener("focus", resumeHostSession);
    document.addEventListener("visibilitychange", resumeHostSession);
    if (socket.connected) resumeHostSession();
    return () => {
      socket.off("connect", resumeHostSession);
      window.removeEventListener("focus", resumeHostSession);
      document.removeEventListener("visibilitychange", resumeHostSession);
    };
  }, [snapshot?.roomCode, snapshot?.hostToken]);

  useEffect(() => {
    previewRequest.current += 1;
    setPreviewQuiz(null);
    setPreviewMessage("");
    setPreviewLoading(false);
  }, [selectedQuizIds, vocabularyLessons]);

  const loginTeacher = () => {
    setAuthMessage("");
    fetch("/api/auth/teacher", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "老師密碼錯誤。");
        localStorage.setItem(teacherAuthStorageKey, "ok");
        setAuthenticated(true);
      })
      .catch((error) => setAuthMessage(error.message));
  };

  const createRoom = () => {
    if (creatingRoom) return;
    setCreatingRoom(true);
    setMessage("");
    socket.timeout(120000).emit("host:createRoom", { quizIds: selectedQuizIds, vocabularyLessons, questionCount }, (error: Error | null, reply: SocketReply) => {
      setCreatingRoom(false);
      if (error || !reply?.ok || !reply.roomCode || !reply.hostToken || !reply.snapshot) {
        setMessage(reply?.error || "建立房間未完成，請檢查連線後重試。");
        return;
      }
      localStorage.setItem(hostStorageKey, JSON.stringify({ roomCode: reply.roomCode, hostToken: reply.hostToken, quizTitle: reply.snapshot?.quiz.title }));
      setSavedHost(null);
      setSnapshot(reply.snapshot);
    });
  };

  const createReviewRoom = () => {
    setMessage("");
    socket.emit("host:createReviewRoom", { sessionIds: selectedHistoryIds }, (reply: SocketReply) => {
      if (!reply.ok || !reply.roomCode || !reply.hostToken || !reply.snapshot) {
        setMessage(reply.error || "建立錯題重練場次失敗。");
        return;
      }
      localStorage.setItem(hostStorageKey, JSON.stringify({ roomCode: reply.roomCode, hostToken: reply.hostToken, quizTitle: reply.snapshot?.quiz.title }));
      setSavedHost(null);
      setSnapshot(reply.snapshot);
      setSelectedHistoryIds([]);
    });
  };

  const resumeRoom = () => {
    if (!savedHost) return;
    setResumeMessage("");
    socket.emit("host:resume", savedHost, (reply: SocketReply) => {
      if (reply.ok && reply.snapshot) {
        setSnapshot(reply.snapshot);
        setSavedHost(null);
      } else {
        setResumeMessage("上一個場次已失效，可能是 Render 重新部署、重啟或睡著後清掉了進行中場次。請建立新場次。");
      }
    });
  };

  const resetRoom = () => {
    if (snapshot && !window.confirm("確定要建立新場次嗎？目前控制頁會離開現在這場。")) return;
    if (snapshot?.hostToken) {
      socket.emit("host:leaveRoom", { roomCode: snapshot.roomCode, hostToken: snapshot.hostToken });
    }
    localStorage.removeItem(hostStorageKey);
    setSnapshot(null);
    setSavedHost(null);
    setResumeMessage("");
    setMessage("");
  };

  const renameStudent = (studentId: string, newName: string) => {
    if (!snapshot?.hostToken) return;
    socket.emit("host:renameStudent", { roomCode: snapshot.roomCode, hostToken: snapshot.hostToken, studentId, newName }, (reply: SocketReply) => {
      if (!reply.ok) setMessage(reply.error || "改名失敗。");
    });
  };

  const kickStudent = (studentId: string) => {
    if (!snapshot?.hostToken) return;
    const student = snapshot.students.find((item) => item.id === studentId);
    if (!student || !window.confirm(`確定要踢除「${student.name}」嗎？此帳號將移出本場名單與排名，不再列入等待作答人數。`)) return;
    socket.timeout(5000).emit("host:kickStudent", { roomCode: snapshot.roomCode, hostToken: snapshot.hostToken, studentId }, (error: Error | null, reply: SocketReply) => {
      if (error || !reply.ok) setMessage(reply?.error || "踢除未確認，請檢查連線後再試。");
    });
  };

  const hostAction = (eventName: string) => {
    if (!snapshot?.hostToken) return;
    if (eventName === "host:endGame" && !window.confirm("確定要結束遊戲嗎？結束後不能回到這一題繼續作答。")) return;
    setMessage("");
    socket.emit(eventName, { roomCode: snapshot.roomCode, hostToken: snapshot.hostToken }, (reply: SocketReply) => {
      if (!reply.ok) setMessage(reply.error || "操作失敗。");
    });
  };

  const previewSelectedQuiz = () => {
    if (selectedQuizIds.length === 0 && vocabularyLessons.length === 0) return;
    const requestId = ++previewRequest.current;
    setPreviewLoading(true);
    setPreviewMessage("");
    const urls = selectedQuizIds.map((quizId) => `/api/quizzes/${encodeURIComponent(quizId)}`);
    if (vocabularyLessons.length) urls.push(`/api/vocabulary/preview?lessons=${vocabularyLessons.join(",")}`);
    Promise.all(urls.map(async (url) => {
      const response = await fetch(url);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "載入題目預覽失敗。");
      return data.quiz as QuizDetail;
    }))
      .then((selectedQuizzes) => {
        if (requestId !== previewRequest.current) return;
        if (selectedQuizzes.length === 1) {
          setPreviewQuiz(selectedQuizzes[0]);
          return;
        }
        setPreviewQuiz({
          id: `mixed-preview-${selectedQuizzes.map((quiz) => quiz.id).join("-")}`,
          title: `混合題庫（${selectedQuizzes.length} 份）`,
          date: selectedQuizzes.map((quiz) => quiz.date).sort().slice(-1)[0] || "",
          defaultTimeLimitSec: 20,
          questions: selectedQuizzes.flatMap((quiz) =>
            quiz.questions.map((question) => ({
              ...question,
              timeLimitSec: question.timeLimitSec || quiz.defaultTimeLimitSec
            }))
          )
        });
      })
      .catch((error) => {
        if (requestId !== previewRequest.current) return;
        setPreviewQuiz(null);
        setPreviewMessage(error.message);
      })
      .finally(() => { if (requestId === previewRequest.current) setPreviewLoading(false); });
  };

  const toggleQuiz = (quizId: string) => {
    setSelectedQuizIds((current) =>
      current.includes(quizId)
        ? current.filter((id) => id !== quizId)
        : [...current, quizId]
    );
  };

  const selectedQuestionTotal = quizzes
    .filter((quiz) => selectedQuizIds.includes(quiz.id))
    .reduce((total, quiz) => total + quiz.questionCount, 0)
    + (vocabularyCatalogue?.lessons.filter((item) => vocabularyLessons.includes(item.lesson)).reduce((sum, item) => sum + item.wordCount, 0) || 0);
  const hasSelection = selectedQuizIds.length > 0 || vocabularyLessons.length > 0;
  const selectionLocked = Boolean(snapshot) || creatingRoom;

  const isLocalOrigin = window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";
  const joinUrl = snapshot ? `${window.location.origin}/join?room=${snapshot.roomCode}` : "";
  const lanJoinUrls = snapshot && networkInfo && isLocalOrigin ? networkInfo.lan.map((url) => `${url}/join?room=${snapshot.roomCode}`) : [];
  const primaryJoinUrl = lanJoinUrls[0] || joinUrl;
  const displayUrl = snapshot ? `${window.location.origin}/display/${snapshot.roomCode}` : "";

  if (!authReady) {
    return (
      <main className="center-page">
        <section className="panel narrow">
          <h1>老師控制頁</h1>
          <p>正在檢查老師權限...</p>
        </section>
      </main>
    );
  }

  if (passwordRequired && !authenticated) {
    return (
      <main className="center-page">
        <section className="panel narrow">
          <h1>老師控制頁</h1>
          <p className="hint">請輸入老師管理密碼。</p>
          <label>
            老師密碼
            <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} onKeyDown={(event) => event.key === "Enter" && loginTeacher()} />
          </label>
          <button onClick={loginTeacher}>登入</button>
          {authMessage && <p className="notice error">{authMessage}</p>}
        </section>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Teacher Console</p>
          <h1>老師控制頁</h1>
        </div>
        <span className="status-pill">{snapshot ? `加入碼 ${snapshot.roomCode}` : "尚未建立場次"}</span>
      </header>

      <section className="grid two">
        <div className="panel">
          <h2>選擇測驗</h2>
          <p className="hint">可勾選一個或多個題庫，系統會把所有已選題目混合後隨機出題。</p>
          {savedHost && !snapshot && (
            <div className="resume-card">
              <strong>偵測到上一個場次</strong>
              <p>{savedHost.quizTitle || "上一個測驗"} / 加入碼 {savedHost.roomCode}</p>
              <div className="actions">
                <button onClick={resumeRoom}>返回剛剛那場</button>
                <button className="secondary" onClick={resetRoom}>建立新場次</button>
              </div>
              {resumeMessage && <p className="notice error">{resumeMessage}</p>}
            </div>
          )}
          <div className="quiz-checklist" aria-label="題庫選擇">
            {groupQuizzes(quizzes).map((group) => (
              <fieldset className="quiz-checklist-group" key={group.topic.key} disabled={selectionLocked}>
                <legend>{group.topic.label}</legend>
                {group.items.map((quiz) => {
                  const difficulty = quizDifficulty(quiz);
                  return (
                    <label className={`quiz-check-option ${selectedQuizIds.includes(quiz.id) ? "selected" : ""}`} key={quiz.id}>
                      <input
                        type="checkbox"
                        checked={selectedQuizIds.includes(quiz.id)}
                        onChange={() => toggleQuiz(quiz.id)}
                      />
                      <span>
                        <strong>{difficulty.label ? `${difficulty.label}｜` : ""}{quizShortLabel(quiz)}</strong>
                        <small>{quiz.questionCount} 題・{quiz.date}</small>
                      </span>
                    </label>
                  );
                })}
              </fieldset>
            ))}
            {quizzes.length === 0 && <p className="empty">目前沒有可用的題庫。</p>}
          </div>
          <VocabularySelector selected={vocabularyLessons} onChange={setVocabularyLessons} catalogue={vocabularyCatalogue} onCatalogue={setVocabularyCatalogue} disabled={selectionLocked} />
          <div className="quiz-selection-summary">
            <span aria-live="polite">已選 {selectedQuizIds.length} 份題庫{vocabularyLessons.length > 0 ? `＋${vocabularyLessons.length} 課單字` : ""}，共 {selectedQuestionTotal} 題</span>
            <div className="actions compact">
              <button className="secondary btn-sm" onClick={() => setSelectedQuizIds(quizzes.map((quiz) => quiz.id))} disabled={selectionLocked || selectedQuizIds.length === quizzes.length}>
                全選上方題庫
              </button>
              <button className="secondary btn-sm" onClick={() => { setSelectedQuizIds([]); setVocabularyLessons([]); }} disabled={selectionLocked || !hasSelection}>
                全部清除
              </button>
              <button className="secondary btn-sm" onClick={previewSelectedQuiz} disabled={!hasSelection || previewLoading || creatingRoom}>
                {previewLoading ? "載入中" : "預覽題目"}
              </button>
            </div>
          </div>
          {vocabularyLessons.length > 0 && <p className="hint">單字題會交錯測英文與中文，每個單字先出一題；選項與出題順序隨機排列。{selectedQuizIds.length > 0 && <>目前也勾選了上方題庫。<button className="secondary btn-sm" onClick={() => setSelectedQuizIds([])} disabled={selectionLocked}>只測單字</button></>}</p>}
          <label>
            每場題數
            <select value={questionCount} onChange={(event) => setQuestionCount(event.target.value)} disabled={selectionLocked}>
              <option value="10">隨機 10 題</option>
              <option value="5">隨機 5 題</option>
              <option value="15">隨機 15 題</option>
              <option value="20">隨機 20 題</option>
              <option value="all">全部題目</option>
            </select>
          </label>
          <div className="actions">
            <button onClick={createRoom} disabled={!hasSelection || selectionLocked}>{creatingRoom ? "正在建立場次…" : "建立場次"}</button>
            <button className="secondary" onClick={resetRoom} disabled={creatingRoom}>建立新場次</button>
          </div>
          {message && <p className="notice error">{message}</p>}
          {previewMessage && <p className="notice error">{previewMessage}</p>}
        </div>

        <div className="panel">
          <h2>學生加入方式</h2>
          {snapshot ? (
            <>
              <div className="qr-panel qr-panel-stacked">
                <QRCodeSVG value={primaryJoinUrl} size={180} />
                <div className="qr-room-code">
                  <span>加入碼</span>
                  <strong>{snapshot.roomCode}</strong>
                </div>
              </div>
              <CopyLine label="加入連結" value={primaryJoinUrl} />
              <CopyLine label="投影頁" value={displayUrl} />
            </>
          ) : (
            <p className="empty">建立場次後會顯示連結和加入碼。</p>
          )}
          <p className="hint">老師頁重新整理通常可以恢復；但 Render 重新部署、重啟或免費方案睡著後，進行中的場次會失效。已保存到 Supabase 的歷史資料不會消失。</p>
          {snapshot && <RoomPanel snapshot={snapshot} embedded onRename={renameStudent} onKick={kickStudent} />}
        </div>
      </section>

      {previewQuiz && <QuizPreviewPanel quiz={previewQuiz} />}

      {snapshot && (
        <section className="grid two">
          <div className="panel">
            <h2>遊戲控制</h2>
            <GameStatus snapshot={snapshot} />
            <HostGameActions
              key={`${snapshot.roomCode}-${snapshot.currentQuestionIndex}`}
              snapshot={snapshot}
              hostAction={hostAction}
            />
            <p className="hint">每題會依題目設定自動倒數，時間到自動公布答案。非最後一題時按「下一題」，最後一題請按「結束遊戲」。</p>
            <p className="hint">成績會自動保存到 Supabase，可在下方「歷史場次」查看紀錄並建立錯題重練。</p>
          </div>
          <HostQuestionPanel snapshot={snapshot} />
          {snapshot.status === "finished" && (
            <section className="panel final-score-panel">
              <h2>結算分數</h2>
              <Leaderboard snapshot={snapshot} />
            </section>
          )}
        </section>
      )}

      {snapshot?.status === "finished" && snapshot.reports && snapshot.reports.length > 0 && (
        <section className="panel reports-panel">
          <h2>學生檢舉紀錄（{snapshot.reports.length} 筆）</h2>
          <p className="hint">以下為學生提交的檢舉，僅老師可見。</p>
          <div className="report-list">
            {snapshot.reports.map((report, i) => (
              <div className="report-row" key={i}>
                <span className="report-reporter">{report.reporterName}</span>
                <span className="report-arrow">→ 檢舉 →</span>
                <span className="report-target">{report.targetName}</span>
                <span className="report-reason">{report.reason}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {snapshot && <TeacherMessagePanel snapshot={snapshot} />}

      <section className="panel">
        <div className="section-header">
          <div>
            <h2>歷史場次</h2>
            <p className="hint">接上 Supabase 後，已完成的場次會保留在這裡，Render 睡著或重啟也不會消失。</p>
          </div>
          <div className="actions compact">
            <button onClick={createReviewRoom} disabled={selectedHistoryIds.length === 0 || Boolean(snapshot)}>從勾選場次建立錯題重練</button>
            <button className="secondary" onClick={() => fetchHistory(setHistory)}>重新整理</button>
          </div>
        </div>
        {selectedHistoryIds.length > 0 && <p className="hint">已勾選 {selectedHistoryIds.length} 場；錯題重練會整合答錯和未作答題目，最多 10 題。</p>}
        {!history.enabled && <p className="notice">尚未設定 Supabase 環境變數，歷史場次目前不會永久保存。</p>}
        {history.enabled && history.sessions.length === 0 && <p className="empty">目前還沒有歷史場次。</p>}
        <AggregationPanel history={history} />
        <div className="history-list">
          {history.sessions.map((session) => (
            <div className="history-row" key={session.id}>
              <div>
                <label className="history-check">
                  <input
                    type="checkbox"
                    checked={selectedHistoryIds.includes(session.id)}
                    onChange={(event) => toggleSelectedHistory(session.id, event.target.checked, setSelectedHistoryIds)}
                  />
                  <span>
                    <strong>{formatDateTime(session.created_at)}｜{session.quiz_title}</strong>
                    <p>加入碼 {session.room_code} / {statusText(session.status)}</p>
                  </span>
                </label>
              </div>
              <div className="history-meta">
                <span>{session.summary?.length || 0} 人</span>
                <button className="secondary" onClick={() => toggleHistoryDetail(session.id, historyDetails, setHistoryDetails)}>
                  {historyDetails[session.id] ? "收合紀錄" : "查看紀錄"}
                </button>
              </div>
              {historyDetails[session.id] && <HistoryDetailPanel detail={historyDetails[session.id]} />}
            </div>
          ))}
        </div>
      </section>
    </main>
  );
}

function HostGameActions({ snapshot, hostAction }: { snapshot: Snapshot; hostAction: (eventName: string) => void }) {
  const [advancing, setAdvancing] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const isLastQuestion = snapshot.currentQuestionIndex >= snapshot.quiz.questionCount - 1;
  const canAdvance = snapshot.status === "results" && !isLastQuestion && !advancing;

  const nextQuestion = () => {
    if (!canAdvance || !snapshot.hostToken) return;
    if (!socket.connected) {
      setErrorMessage("連線中斷，請等重新連線後再按「下一題」。");
      return;
    }
    setErrorMessage("");
    setAdvancing(true);
    socket.timeout(5000).emit("host:nextQuestion", {
      roomCode: snapshot.roomCode,
      hostToken: snapshot.hostToken,
      expectedQuestionIndex: snapshot.currentQuestionIndex
    }, (error: Error | null, reply?: SocketReply) => {
      setAdvancing(false);
      if (error || !reply?.ok) {
        setErrorMessage(reply?.error || "換題尚未確認，請檢查連線後再試一次。");
      }
    });
  };

  return (
    <>
      <div className="actions">
        <button onClick={() => hostAction("host:startGame")} disabled={snapshot.status !== "waiting"}>開始遊戲</button>
        <button className="secondary" onClick={() => hostAction("host:closeQuestion")} disabled={snapshot.status !== "question"}>提前公布答案</button>
        <button onClick={nextQuestion} disabled={!canAdvance}>{advancing ? "換題中…" : "下一題"}</button>
        <button className="danger" onClick={() => hostAction("host:endGame")} disabled={snapshot.status === "finished"}>結束遊戲</button>
      </div>
      {errorMessage && snapshot.status === "results" && <p className="notice error" role="status">{errorMessage}</p>}
    </>
  );
}

function JoinPage() {
  const params = new URLSearchParams(window.location.search);
  const initialRoom = params.get("room") || window.location.pathname.split("/").filter(Boolean)[1] || "";
  const savedStudent = readJson<{ id: string; roomCode: string; name?: string }>(studentStorageKey);
  const [roomCode, setRoomCode] = useState(initialRoom.toUpperCase());
  const [name, setName] = useState(savedStudent?.name || "");
  const [studentId, setStudentId] = useState(savedStudent?.id || "");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [message, setMessage] = useState("");
  const [joining, setJoining] = useState(false);
  const [connected, setConnected] = useState(socket.connected);
  const joinPending = useRef(false);
  const activeStudent = useRef<{ roomCode: string; studentId: string; name: string } | null>(null);
  const nameLength = getStudentNameLength(name);
  const nameError = nameLength > STUDENT_NAME_MAX_LENGTH ? validateStudentName(name) : "";

  const acceptSession = (reply: SocketReply) => {
    if (!reply.studentId || !reply.snapshot?.me) return;
    const session = { roomCode: reply.snapshot.roomCode, studentId: reply.studentId, name: reply.snapshot.me.name };
    activeStudent.current = session;
    setStudentId(session.studentId);
    setRoomCode(session.roomCode);
    setName(session.name);
    localStorage.setItem(studentStorageKey, JSON.stringify({ id: session.studentId, roomCode: session.roomCode, name: session.name }));
    setSnapshot(reply.snapshot);
  };

  useEffect(() => {
    const update = (next: Snapshot) => {
      if (activeStudent.current?.studentId !== next.me?.id || activeStudent.current?.roomCode !== next.roomCode) return;
      activeStudent.current.name = next.me!.name;
      setSnapshot(next);
    };
    const removed = ({ error }: { error: string }) => {
      activeStudent.current = null;
      localStorage.removeItem(studentStorageKey);
      setStudentId("");
      setSnapshot(null);
      setMessage(error);
    };
    const checkConnection = (request: { roomCode: string; studentId: string }, acknowledge: (reply: { ok: boolean }) => void) => {
      acknowledge({ ok: activeStudent.current?.roomCode === request.roomCode && activeStudent.current?.studentId === request.studentId });
    };
    socket.on("student:update", update);
    socket.on("student:removed", removed);
    socket.on("student:checkConnection", checkConnection);
    return () => {
      socket.off("student:update", update);
      socket.off("student:removed", removed);
      socket.off("student:checkConnection", checkConnection);
    };
  }, []);

  useEffect(() => {
    const resume = () => {
      setConnected(socket.connected);
      const session = activeStudent.current;
      if (!session || !socket.connected || document.visibilityState === "hidden" || joinPending.current) return;
      joinPending.current = true;
      socket.timeout(5000).emit("student:join", session, (error: Error | null, reply: SocketReply) => {
        joinPending.current = false;
        if (activeStudent.current !== session) return;
        if (!error && reply.ok) acceptSession(reply);
        else if (reply?.removed) {
          activeStudent.current = null;
          localStorage.removeItem(studentStorageKey);
          setStudentId("");
          setSnapshot(null);
          setMessage(reply.error || "此帳號已被移出。");
        }
      });
    };
    const disconnected = () => setConnected(false);

    socket.on("connect", resume);
    socket.on("disconnect", disconnected);
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    // 回到頁面或短暫重連時若前一個請求尚未結束，下一次同步仍能修復狀態。
    const syncTimer = window.setInterval(resume, 10000);
    return () => {
      window.clearInterval(syncTimer);
      socket.off("connect", resume);
      socket.off("disconnect", disconnected);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, []);

  const join = () => {
    if (joinPending.current) return;
    const validationError = validateStudentName(name);
    if (validationError) {
      setMessage(validationError);
      return;
    }
    if (!socket.connected) {
      setMessage("尚未連上伺服器，請稍候再試。");
      return;
    }
    joinPending.current = true;
    setJoining(true);
    setMessage("");
    socket.timeout(5000).emit("student:join", { roomCode, name: normalizeStudentName(name), studentId }, (error: Error | null, reply: SocketReply) => {
      joinPending.current = false;
      setJoining(false);
      if (error || !reply.ok || !reply.studentId || !reply.snapshot) {
        if (reply?.removed) {
          localStorage.removeItem(studentStorageKey);
          setStudentId("");
        }
        setMessage(reply?.error || "尚未收到加入回覆，請再試一次。");
        return;
      }
      acceptSession(reply);
    });
  };

  if (!snapshot) {
    return (
      <main className="center-page">
        <section className="panel narrow">
          <h1>加入課堂問答</h1>
          <label>
            房間代碼
            <input value={roomCode} onChange={(event) => setRoomCode(event.target.value.toUpperCase())} placeholder="例如 A4K7M9" />
          </label>
          <label>
            姓名
            <input
              value={name}
              onChange={(event) => { setName(event.target.value); setMessage(""); }}
              placeholder={`請輸入你的名字（最多 ${STUDENT_NAME_MAX_LENGTH} 個字）`}
              aria-invalid={Boolean(nameError)}
              aria-describedby={nameError ? "student-name-hint student-name-error" : "student-name-hint"}
            />
          </label>
          <p id="student-name-hint" className="hint">姓名最多 {STUDENT_NAME_MAX_LENGTH} 個字，目前 {nameLength} / {STUDENT_NAME_MAX_LENGTH} 字。</p>
          {nameError && <p id="student-name-error" className="notice error" role="alert">{nameError}</p>}
          <button onClick={join} disabled={joining || !connected || Boolean(nameError)}>{joining ? "加入中…" : connected ? "加入等待室" : "連線中…"}</button>
          {message && <p className="notice error">{message}</p>}
        </section>
      </main>
    );
  }

  return <StudentGame snapshot={snapshot} roomCode={roomCode} studentId={studentId} connected={connected} />;
}

function StudentGame({ snapshot, roomCode, studentId, connected }: { snapshot: Snapshot; roomCode: string; studentId: string; connected: boolean }) {
  const [message, setMessage] = useState("");

  const answer = (selectedIndex: number) => {
    setMessage("");
    socket.emit("student:answer", { roomCode, studentId, selectedIndex }, (reply: SocketReply) => {
      if (!reply.ok) setMessage(reply.error || "送出失敗。");
    });
  };

  return (
    <main className="app-shell student-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Room {snapshot.roomCode}</p>
          <h1>{snapshot.quiz.title}</h1>
        </div>
        <span className="status-pill student-score-pill">
          <span title={snapshot.me?.name}>{snapshot.me?.name}</span>
          <strong>{snapshot.me?.totalScore ?? 0} 分</strong>
        </span>
      </header>

      {!connected && <p className="notice error" role="status">連線中斷，正在重新連線。你的作答資格仍會保留。</p>}
      <TeacherMessageInbox messages={snapshot.teacherMessages || []} roomCode={roomCode} studentId={studentId} />

      {snapshot.status === "waiting" && (
        <section className="panel hero-panel">
          <h2>已加入等待室</h2>
          <p>請等待老師開始遊戲。</p>
        </section>
      )}

      {(snapshot.status === "question" || snapshot.status === "results") && snapshot.question && (
        <section className="panel question-panel">
          <StudentTimerBar snapshot={snapshot} />
          <div className="student-question-content">
            <h2>{snapshot.question.prompt}</h2>
            <QuestionOptions
              snapshot={snapshot}
              onAnswer={answer}
              disabled={!connected || snapshot.status !== "question" || Boolean(snapshot.me?.answeredCurrent)}
              showCounts={snapshot.status === "results"}
            />
          </div>
          {message && <p className="notice error">{message}</p>}
          {snapshot.status === "results" && (
            <>
              <ResultBlock snapshot={snapshot} showStats={false} />
              <section className="student-round-ranking" aria-labelledby="student-round-ranking-title">
                <h3 id="student-round-ranking-title">全班即時排名</h3>
                <Leaderboard snapshot={snapshot} studentId={studentId} />
              </section>
            </>
          )}
        </section>
      )}

      {snapshot.status === "finished" && (
        <section className="panel">
          <h2>遊戲結束</h2>
          <Leaderboard snapshot={snapshot} studentId={studentId} />
          <StudentReportPanel snapshot={snapshot} roomCode={roomCode} studentId={studentId} />
          <StudentWrongAnswerReview wrongAnswers={snapshot.wrongAnswers || []} />
        </section>
      )}
    </main>
  );
}

function DisplayPage({ roomCode }: { roomCode: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [message, setMessage] = useState("");

  useEffect(() => {
    socket.emit("display:join", { roomCode: roomCode.toUpperCase() }, (reply: SocketReply) => {
      if (!reply.ok || !reply.snapshot) setMessage(reply.error || "投影頁加入失敗。");
      else setSnapshot(reply.snapshot);
    });
    socket.on("room:update", setSnapshot);
    return () => {
      socket.off("room:update", setSnapshot);
    };
  }, [roomCode]);

  if (!snapshot) {
    return (
      <main className="center-page">
        <section className="panel narrow">
          <h1>投影頁</h1>
          <p>{message || "正在連線..."}</p>
        </section>
      </main>
    );
  }

  return (
    <main className="display-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Room {snapshot.roomCode}</p>
          <h1>{snapshot.quiz.title}</h1>
        </div>
        <span className="status-pill">{statusText(snapshot.status)}</span>
      </header>
      {snapshot.status === "waiting" && <RoomPanel snapshot={snapshot} />}
      {(snapshot.status === "question" || snapshot.status === "results") && snapshot.question && (
        <section className="panel question-panel">
          <GameStatus snapshot={snapshot} />
          <h2>{snapshot.question.prompt}</h2>
          <QuestionOptions snapshot={snapshot} variant="display" showCounts={snapshot.status === "results"} />
          {snapshot.status === "results" && <ResultBlock snapshot={snapshot} />}
        </section>
      )}
      {snapshot.status === "finished" && (
        <section className="panel">
          <h2>最終排行榜</h2>
          <Leaderboard snapshot={snapshot} />
        </section>
      )}
    </main>
  );
}

function RoomPanel({ snapshot, embedded = false, onRename, onKick }: { snapshot: Snapshot; embedded?: boolean; onRename?: (studentId: string, newName: string) => void; onKick?: (studentId: string) => void }) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [renameMessage, setRenameMessage] = useState("");
  const editNameLength = getStudentNameLength(editName);
  const editNameError = editNameLength > STUDENT_NAME_MAX_LENGTH ? validateStudentName(editName) : renameMessage;
  const [checking, setChecking] = useState(false);
  const [connectionMessage, setConnectionMessage] = useState("");

  const checkConnections = () => {
    if (!snapshot.hostToken || checking) return;
    setChecking(true);
    setConnectionMessage("");
    socket.timeout(5000).emit("host:checkConnections", { roomCode: snapshot.roomCode, hostToken: snapshot.hostToken }, (error: Error | null, reply: SocketReply) => {
      setChecking(false);
      if (error || !reply.ok || !reply.snapshot) {
        setConnectionMessage(reply?.error || "檢查未完成，請確認老師端網路後再試。");
        return;
      }
      const onlineCount = reply.snapshot.students.filter((student) => student.connected).length;
      setConnectionMessage(`檢查完成：${onlineCount} 人在線，${reply.snapshot.students.length - onlineCount} 人離線或未回應。`);
    });
  };

  const startEdit = (student: Snapshot["students"][0]) => {
    setEditingId(student.id);
    setEditName(student.name);
    setRenameMessage("");
  };

  const commitEdit = () => {
    const validationError = validateStudentName(editName);
    if (validationError) {
      setRenameMessage(validationError);
      return;
    }
    if (editingId && onRename) {
      onRename(editingId, normalizeStudentName(editName));
    }
    setEditingId(null);
  };

  return (
    <div className={embedded ? "room-panel embedded" : "panel room-panel"}>
      <h2>{snapshot.status === "waiting" ? "等待室" : "學生名單"}</h2>
      <p className="big-code">{snapshot.roomCode}</p>
      <p className="hint">這是加入碼。學生點連結會自動帶入；沒有連結時，也可以在加入頁輸入這組代碼。</p>
      {onKick && <>
        <button className="secondary" onClick={checkConnections} disabled={checking}>{checking ? "檢查中…" : "檢查連線"}</button>
        <p className="hint">離線且尚未作答的學生仍會列入等待。全員答完才倒數 3 秒；原定答題時間到仍會公布答案。重複帳號可按「踢除」。</p>
        {connectionMessage && <p role="status" className="hint">{connectionMessage}</p>}
      </>}
      <div className="student-list">
        {snapshot.students.map((student) => (
          <div className="student-row" key={student.id}>
            <div className="student-identity">
            {onRename && editingId === student.id ? (
              <>
                <div className="student-rename-field">
                  <input
                    className="student-rename-input"
                    value={editName}
                    onChange={(e) => { setEditName(e.target.value); setRenameMessage(""); }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) commitEdit();
                      if (e.key === "Escape") setEditingId(null);
                    }}
                    autoFocus
                    aria-label="學生姓名"
                    aria-invalid={Boolean(editNameError)}
                    aria-describedby={`rename-hint-${student.id}`}
                  />
                  <p id={`rename-hint-${student.id}`} className={editNameError ? "name-validation-error" : "hint"} role={editNameError ? "alert" : undefined}>
                    {editNameError || `${editNameLength} / ${STUDENT_NAME_MAX_LENGTH} 字`}
                  </p>
                </div>
                <button className="btn-sm" onClick={commitEdit} disabled={Boolean(editNameError)}>確認</button>
                <button className="secondary btn-sm" onClick={() => setEditingId(null)}>取消</button>
              </>
            ) : (
              <span className="student-name">{student.name}</span>
            )}
            </div>
            <div className="student-details">
            <span className="student-score">{student.totalScore} 分</span>
            <span className={`student-status ${student.connected ? "online" : "offline"}`}>
              {student.connected ? "在線" : "離線"}{snapshot.status === "question" ? student.answeredCurrent ? "・已答" : "・未答" : ""}
            </span>
            {onRename && editingId !== student.id && (
              <button className="secondary btn-sm" onClick={() => startEdit(student)}>改名</button>
            )}
            {onKick && <button className="danger btn-sm" onClick={() => onKick(student.id)} aria-label={`踢除 ${student.name}`}>踢除</button>}
            </div>
          </div>
        ))}
        {snapshot.students.length === 0 && <p className="empty">尚無學生加入。</p>}
      </div>
    </div>
  );
}

function StudentTimerBar({ snapshot }: { snapshot: Snapshot }) {
  const isAutoReveal = snapshot.status === "question" && snapshot.autoRevealRemainingMs > 0;
  const activeRemainingMs = isAutoReveal ? snapshot.autoRevealRemainingMs : snapshot.timeRemainingMs;
  const activeTotalMs = isAutoReveal ? snapshot.autoRevealDelayMs : snapshot.questionTimeLimitMs;
  const [tick, setTick] = useState(Date.now());
  const [baseline, setBaseline] = useState({
    remainingMs: activeRemainingMs,
    totalMs: activeTotalMs,
    receivedAt: Date.now()
  });

  useEffect(() => {
    setBaseline({
      remainingMs: activeRemainingMs,
      totalMs: activeTotalMs,
      receivedAt: Date.now()
    });
  }, [
    snapshot.status,
    snapshot.currentQuestionIndex,
    snapshot.timeRemainingMs,
    snapshot.autoRevealRemainingMs,
    snapshot.questionTimeLimitMs,
    snapshot.autoRevealDelayMs
  ]);

  useEffect(() => {
    const id = window.setInterval(() => setTick(Date.now()), 100);
    return () => window.clearInterval(id);
  }, []);

  const remainingMs = snapshot.status === "question"
    ? Math.max(0, baseline.remainingMs - (tick - baseline.receivedAt))
    : 0;
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const percent = baseline.totalMs > 0 ? Math.max(0, Math.min(100, (remainingMs / baseline.totalMs) * 100)) : 0;

  return (
    <div className={`student-timer ${isAutoReveal ? "auto-reveal" : ""}`}>
      <div className="student-timer-meta">
        <span>{isAutoReveal ? "即將公布答案" : statusText(snapshot.status)}</span>
        <span>第 {Math.max(0, snapshot.currentQuestionIndex) + 1} / {snapshot.quiz.questionCount} 題</span>
      </div>
      <div className="student-timer-track" aria-label={isAutoReveal ? "即將公布答案倒數" : "作答倒數"}>
        <div className="student-timer-fill" style={{ width: `${percent}%` }} />
        <strong>{isAutoReveal ? `${seconds} 秒後公布` : `${seconds} 秒`}</strong>
      </div>
    </div>
  );
}

function GameStatus({ snapshot }: { snapshot: Snapshot }) {
  const [tick, setTick] = useState(Date.now());
  const [baseline, setBaseline] = useState({ remainingMs: snapshot.timeRemainingMs, receivedAt: Date.now() });

  useEffect(() => {
    setBaseline({ remainingMs: snapshot.timeRemainingMs, receivedAt: Date.now() });
  }, [snapshot.status, snapshot.currentQuestionIndex, snapshot.timeRemainingMs]);

  useEffect(() => {
    const id = window.setInterval(() => setTick(Date.now()), 250);
    return () => window.clearInterval(id);
  }, []);

  const seconds = Math.max(0, Math.ceil((baseline.remainingMs - (tick - baseline.receivedAt)) / 1000));

  return (
    <div className="game-status">
      <span>{statusText(snapshot.status)}</span>
      <span>第 {Math.max(0, snapshot.currentQuestionIndex) + 1} / {snapshot.quiz.questionCount} 題</span>
      {snapshot.status === "question" && <span>{seconds} 秒</span>}
    </div>
  );
}

function HostQuestionPanel({ snapshot }: { snapshot: Snapshot }) {
  if (!snapshot.question || snapshot.currentQuestionIndex < 0 || snapshot.status === "waiting") return null;
  return (
    <div className="panel question-panel host-question-panel">
      <h2>{snapshot.question.prompt}</h2>
      <QuestionOptions snapshot={snapshot} showCounts />
      {(snapshot.status === "results" || snapshot.status === "finished") && <ResultBlock snapshot={snapshot} showStats={false} />}
    </div>
  );
}

function QuestionOptions({
  snapshot,
  onAnswer,
  disabled = true,
  showCounts = false,
  variant = "answer"
}: {
  snapshot: Snapshot;
  onAnswer?: (selectedIndex: number) => void;
  disabled?: boolean;
  showCounts?: boolean;
  variant?: "answer" | "display";
}) {
  const reveal = snapshot.status === "results" || snapshot.status === "finished";
  const answerIndex = snapshot.question?.answerIndex ?? null;
  const selectedIndex = snapshot.me?.selectedIndex ?? null;
  const gridClass = variant === "display" ? "display-options" : "option-grid";
  const optionClass = variant === "display" ? "display-option" : "option-button";

  return (
    <div className={gridClass}>
      {snapshot.question?.options.map((option, index) => {
        const isSelected = selectedIndex === index;
        const isCorrect = reveal && answerIndex === index;
        const isWrong = reveal && isSelected && answerIndex !== null && answerIndex !== index;
        const className = `${optionClass} ${isSelected ? "selected" : ""} ${isCorrect ? "correct" : ""} ${isWrong ? "wrong" : ""}`;
        const content = (
          <>
            <span className="option-letter">{String.fromCharCode(65 + index)}</span>
            <span className="option-text">{option}</span>
            {showCounts && <span className="option-count">{snapshot.stats?.optionCounts[index] || 0} 人</span>}
          </>
        );

        if (!onAnswer) {
          return (
            <div className={className} key={`${index}-${option}`}>
              {content}
            </div>
          );
        }

        return (
          <button
            key={`${index}-${option}`}
            className={className}
            onClick={() => onAnswer(index)}
            disabled={disabled}
          >
            {content}
          </button>
        );
      })}
    </div>
  );
}

function ResultBlock({ snapshot, showStats = true }: { snapshot: Snapshot; showStats?: boolean }) {
  return (
    <div className={`results-grid ${snapshot.questionResults ? "with-question-results" : ""}`}>
      <div className="result-details">
        {snapshot.question?.explanation && (
          <section className="result-explanation">
            <h3>題目答案的解釋</h3>
            <p className="explanation">{snapshot.question.explanation}</p>
          </section>
        )}
        {showStats && <section className="answer-stats-section">
          <h3>作答統計</h3>
          <AnswerStats snapshot={snapshot} revealCorrect />
        </section>}
      </div>
      {snapshot.questionResults && <QuestionResults snapshot={snapshot} />}
    </div>
  );
}

function TeacherMessagePanel({ snapshot }: { snapshot: Snapshot }) {
  const [text, setText] = useState("");
  const [targetStudentId, setTargetStudentId] = useState(snapshot.students[0]?.id || "");
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (!snapshot.students.some((student) => student.id === targetStudentId)) {
      setTargetStudentId(snapshot.students[0]?.id || "");
    }
  }, [snapshot.students, targetStudentId]);

  const sendMessage = () => {
    if (!snapshot.hostToken) return;
    setMessage("");
    socket.emit("host:sendStudentMessage", {
      roomCode: snapshot.roomCode,
      hostToken: snapshot.hostToken,
      studentId: targetStudentId,
      text
    }, (reply: SocketReply) => {
      if (!reply.ok) {
        setMessage(reply.error || "留言傳送失敗。");
        return;
      }
      setText("");
      setMessage("留言已傳送。");
    });
  };

  const sentMessages = [...(snapshot.teacherMessages || [])].reverse().slice(0, 10);

  return (
    <section className="panel teacher-message-panel">
      <div className="section-header">
        <div>
          <h2>給個別學生留言</h2>
          <p className="hint">留言會即時出現在指定學生的畫面，學生看到後 5 秒會自動消失。</p>
        </div>
      </div>
      <label>
        留言內容
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="輸入要給學生的話"
          maxLength={500}
          rows={3}
        />
      </label>
      <div className="message-recipient-row">
        <label>
          傳給這一場的誰
          <select value={targetStudentId} onChange={(event) => setTargetStudentId(event.target.value)} disabled={snapshot.students.length === 0}>
            {snapshot.students.map((student) => (
              <option value={student.id} key={student.id}>{student.name}{student.connected ? "" : "（離線）"}</option>
            ))}
          </select>
        </label>
        <button onClick={sendMessage} disabled={!text.trim() || !targetStudentId}>傳送留言</button>
      </div>
      {message && <p className={`notice ${message.includes("失敗") || message.includes("請") ? "error" : ""}`}>{message}</p>}
      {sentMessages.length > 0 && (
        <div className="teacher-message-log">
          <h3>本場最近留言</h3>
          {sentMessages.map((item) => (
            <div className="teacher-message-row" key={item.id}>
              <div>
                <strong>給 {item.targetName}</strong>
                <span>{formatDateTime(new Date(item.sentAt).toISOString())}</span>
              </div>
              <p>{item.text}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function TeacherMessageInbox({
  messages,
  roomCode,
  studentId
}: {
  messages: NonNullable<Snapshot["teacherMessages"]>;
  roomCode: string;
  studentId: string;
}) {
  useEffect(() => {
    const markVisibleMessagesAsViewed = () => {
      if (document.visibilityState !== "visible") return;
      const messageIds = messages.filter((message) => !message.seenAt).map((message) => message.id);
      if (messageIds.length === 0) return;
      socket.emit("student:viewTeacherMessages", { roomCode, studentId, messageIds });
    };

    markVisibleMessagesAsViewed();
    window.addEventListener("focus", markVisibleMessagesAsViewed);
    document.addEventListener("visibilitychange", markVisibleMessagesAsViewed);
    return () => {
      window.removeEventListener("focus", markVisibleMessagesAsViewed);
      document.removeEventListener("visibilitychange", markVisibleMessagesAsViewed);
    };
  }, [messages, roomCode, studentId]);

  if (messages.length === 0) return null;
  return (
    <section className="panel student-message-panel">
      <h2>老師留言</h2>
      <div className="student-message-list">
        {[...messages].reverse().map((message) => (
          <div className="student-message-row" key={message.id}>
            <p>{message.text}</p>
            <span>{formatDateTime(new Date(message.sentAt).toISOString())}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function StudentWrongAnswerReview({ wrongAnswers }: { wrongAnswers: NonNullable<Snapshot["wrongAnswers"]> }) {
  return (
    <section className="student-wrong-review">
      <h2>本次錯題</h2>
      {wrongAnswers.length === 0 ? (
        <p className="notice">太棒了，這次沒有錯題或未作答題目。</p>
      ) : (
        <div className="student-wrong-list">
          {wrongAnswers.map((question) => (
            <article className="student-wrong-card" key={question.questionIndex}>
              <h3>第 {question.questionIndex + 1} 題｜{question.prompt}</h3>
              <div className="student-review-options">
                {question.options.map((option, optionIndex) => {
                  const isCorrect = optionIndex === question.correctIndex;
                  const isSelected = optionIndex === question.selectedIndex;
                  return (
                    <div className={`student-review-option ${isCorrect ? "correct" : ""} ${isSelected && !isCorrect ? "wrong" : ""}`} key={`${optionIndex}-${option}`}>
                      <span>{String.fromCharCode(65 + optionIndex)}. {option}</span>
                      <strong>{isCorrect ? "正確答案" : isSelected ? "你的答案" : ""}</strong>
                    </div>
                  );
                })}
              </div>
              <p className="student-answer-summary">
                你的答案：{question.selectedIndex === null ? "未作答" : `${String.fromCharCode(65 + question.selectedIndex)}. ${question.options[question.selectedIndex]}（答錯）`}
                <br />
                正確答案：{String.fromCharCode(65 + question.correctIndex)}. {question.options[question.correctIndex]}
              </p>
              <section className="student-review-explanation">
                <h4>解析</h4>
                <p className="explanation">{question.explanation.trim() || "這題尚未提供解析，可以請老師補充說明。"}</p>
              </section>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function QuestionResults({ snapshot }: { snapshot: Snapshot }) {
  const outcomeText = {
    correct: "答對",
    wrong: "答錯",
    unanswered: "未作答"
  };

  return (
    <section className="question-results">
      <h3>這一題誰對誰錯</h3>
      {snapshot.question?.answerIndex != null && (
        <p>正確答案：{String.fromCharCode(65 + snapshot.question.answerIndex)}. {snapshot.question.options[snapshot.question.answerIndex]}</p>
      )}
      <div className="question-result-list">
        {(snapshot.questionResults || []).map((student) => (
          <div className={`question-result-row ${student.outcome}`} key={student.id}>
            <div className="question-result-answer">
              <strong>{student.name}</strong>
              <span>{student.selectedIndex == null ? "未選擇選項" : `選了 ${String.fromCharCode(65 + student.selectedIndex)}. ${snapshot.question?.options[student.selectedIndex] ?? ""}`}</span>
            </div>
            <span>{outcomeText[student.outcome]}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function AnswerStats({ snapshot, revealCorrect }: { snapshot: Snapshot; revealCorrect: boolean }) {
  return (
    <div className="answer-stat-grid">
      {snapshot.question?.options.map((option, index) => {
        const isCorrect = revealCorrect && snapshot.question?.answerIndex === index;
        return (
          <div className={`answer-stat-card ${isCorrect ? "correct" : ""}`} key={`${index}-${option}`}>
            <span className="answer-letter">{String.fromCharCode(65 + index)}</span>
            <span className="answer-text">{option}</span>
            <span className="answer-count">{snapshot.stats?.optionCounts[index] || 0}</span>
          </div>
        );
      })}
      <div className="answer-stat-card unanswered">
        <span className="answer-letter">-</span>
        <span className="answer-text">未作答</span>
        <span className="answer-count">{snapshot.stats?.unanswered || 0}</span>
      </div>
    </div>
  );
}

function Leaderboard({ snapshot, compact = false, studentId }: { snapshot: Snapshot; compact?: boolean; studentId?: string }) {
  const rows = compact ? snapshot.ranking.slice(0, 5) : snapshot.ranking;

  return (
    <div className="leaderboard">
      {rows.map((student) => {
        const isCurrentStudent = student.id === studentId;
        return (
          <div
            className={`rank-row ${student.rank <= 4 ? `rank-award rank-${student.rank}` : ""} ${isCurrentStudent ? "current-student" : ""}`}
            key={student.id}
          >
            <span className="rank-badge">#{student.rank}</span>
            <span className="rank-name-with-report">
              <strong className="rank-name" title={student.name}>{student.name}</strong>
              {isCurrentStudent && <span className="current-student-badge">你</span>}
            </span>
            <span className="score-badge">{student.totalScore} 分</span>
          </div>
        );
      })}
      {rows.length === 0 && <p className="empty">尚無排名。</p>}
    </div>
  );
}

function StudentReportPanel({ snapshot, roomCode, studentId }: { snapshot: Snapshot; roomCode: string; studentId: string }) {
  const [message, setMessage] = useState("");
  const [targetId, setTargetId] = useState("");
  const [reason, setReason] = useState("");
  const reportCandidates = snapshot.ranking.filter((student) => student.id !== studentId);
  const hasReported = Boolean(snapshot.me?.reportedStudentId);

  const reportStudent = () => {
    if (!targetId || !reason || hasReported) return;
    setMessage("");
    socket.emit("student:report", { roomCode, studentId, targetId, reason }, (reply: SocketReply) => {
      if (!reply.ok) {
        setMessage(reply.error || "檢舉失敗。");
        return;
      }
      setMessage("檢舉已送出，老師會收到這筆紀錄。");
    });
  };

  if (reportCandidates.length === 0) return null;

  return (
    <section className="report-panel" aria-labelledby="student-report-title">
      <h3 id="student-report-title">課堂結束檢舉</h3>
      {hasReported ? (
        <p className="notice">檢舉已送出，老師會收到這筆紀錄。</p>
      ) : (
        <>
          <p className="hint">若有同學出現不當行為，可在課堂結束後檢舉。每人每場只能送出 1 次。</p>
          <div className="report-form-grid">
            <label>
              檢舉對象
              <select value={targetId} onChange={(event) => setTargetId(event.target.value)}>
                <option value="">請選擇同學</option>
                {reportCandidates.map((student) => (
                  <option value={student.id} key={student.id}>{student.name}</option>
                ))}
              </select>
            </label>
            <label>
              檢舉原因
              <select value={reason} onChange={(event) => setReason(event.target.value)}>
                <option value="">請選擇原因</option>
                {reportReasons.map((item) => (
                  <option value={item} key={item}>{item}</option>
                ))}
              </select>
            </label>
            <button className="danger" onClick={reportStudent} disabled={!targetId || !reason}>送出檢舉</button>
          </div>
          {message && <p className="notice error">{message}</p>}
        </>
      )}
    </section>
  );
}

function QuizPreviewPanel({ quiz }: { quiz: QuizDetail }) {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <section className={`panel quiz-preview-panel ${collapsed ? "collapsed" : ""}`}>
      <div className="section-header">
        <div>
          <h2>題目預覽</h2>
          <p className="hint">
            {quiz.date}｜{quiz.title}｜共 {quiz.questions.length} 題｜預設 {quiz.defaultTimeLimitSec} 秒
          </p>
        </div>
        <button
          className="secondary"
          onClick={() => setCollapsed((current) => !current)}
          aria-expanded={!collapsed}
        >
          {collapsed ? "展開題目" : "收合題目"}
        </button>
      </div>
      {collapsed ? (
        <p className="quiz-preview-collapsed-note">題目清單已收合，共 {quiz.questions.length} 題。</p>
      ) : (
        <div className="quiz-preview-list">
          {quiz.questions.map((question, questionIndex) => (
            <article className="quiz-preview-question" key={`${questionIndex}-${question.prompt}`}>
              <div className="quiz-preview-question-head">
                <span>第 {questionIndex + 1} 題</span>
                <strong>{question.prompt}</strong>
                <small>{question.timeLimitSec || quiz.defaultTimeLimitSec} 秒</small>
              </div>
              <div className="quiz-preview-options">
                {question.options.map((option, optionIndex) => {
                  const isCorrect = optionIndex === question.answerIndex;
                  return (
                    <div className={`quiz-preview-option ${isCorrect ? "correct" : ""}`} key={`${optionIndex}-${option}`}>
                      <span className="option-letter">{String.fromCharCode(65 + optionIndex)}</span>
                      <span className="option-text">{option}</span>
                      {isCorrect && <span className="correct-label">正解</span>}
                    </div>
                  );
                })}
              </div>
              {question.explanation && (
                <div className="preview-explanation">
                  <strong>解析</strong>
                  <p>{question.explanation}</p>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function HistoryDetailPanel({ detail }: { detail: HistoryDetail }) {
  const questions = groupResponsesByQuestion(detail.responses || []);
  const mistakeSummaries = buildMistakeSummaries(detail);
  return (
    <div className="history-detail">
      <h3>錯題重練建議</h3>
      {mistakeSummaries.length === 0 ? (
        <p className="empty">這一場沒有錯題。</p>
      ) : (
        <div className="mistake-list">
          {mistakeSummaries.slice(0, 5).map((item) => (
            <div className="mistake-row" key={`${item.questionIndex}-${item.prompt}`}>
              <span>第 {item.questionIndex + 1} 題</span>
              <strong>{item.prompt}</strong>
              <span>{item.mistakeCount} 人錯/未答</span>
            </div>
          ))}
        </div>
      )}

      <h3>排行榜</h3>
      <div className="history-table">
        <div className="history-table-head">
          <span>名次</span>
          <span>姓名</span>
          <span>分數</span>
          <span>答對</span>
          <span>正確率</span>
        </div>
        {detail.summary.map((row) => (
          <div className="history-table-row" key={`${row.rank}-${row.studentName}`}>
            <span>#{row.rank}</span>
            <span>{row.studentName}</span>
            <span>{row.totalScore}</span>
            <span>{row.correctCount} / {row.totalQuestions}</span>
            <span>{row.accuracy}</span>
          </div>
        ))}
      </div>

      <h3>每題答題狀況</h3>
      {questions.map((question) => (
        <div className="question-review" key={question.questionIndex}>
          <strong>第 {question.questionIndex + 1} 題：{question.prompt}</strong>
          <div className="answer-chip-list">
            {question.responses.map((response) => (
              <span className={`answer-chip ${response.isCorrect ? "correct" : "wrong"}`} key={`${response.studentName}-${response.questionIndex}`}>
                {response.studentName}: {response.isCorrect ? "答對" : "答錯"}{response.selectedText ? ` (${response.selectedText})` : " (未作答)"}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function buildMistakeSummaries(detail: HistoryDetail) {
  const totalStudents = detail.summary.length;
  return groupResponsesByQuestion(detail.responses || [])
    .map((question) => {
      const wrongAnswers = question.responses.filter((response) => !response.isCorrect).length;
      const unanswered = Math.max(0, totalStudents - question.responses.length);
      return {
        questionIndex: question.questionIndex,
        prompt: question.prompt,
        mistakeCount: wrongAnswers + unanswered
      };
    })
    .filter((item) => item.mistakeCount > 0)
    .sort((a, b) => b.mistakeCount - a.mistakeCount || a.questionIndex - b.questionIndex);
}

function CopyLine({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  const copy = async () => {
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopyFailed(true);
      window.setTimeout(() => setCopyFailed(false), 1800);
    }
  };

  return (
    <div className="copy-line">
      <span>{label}</span>
      <input value={value} readOnly />
      <button className="secondary" onClick={copy}>{copied ? "已複製網址" : copyFailed ? "複製失敗" : "複製"}</button>
    </div>
  );
}

function statusText(status: Snapshot["status"]) {
  const labels = {
    waiting: "等待中",
    question: "作答中",
    results: "公布答案",
    finished: "已結束"
  };
  return labels[status];
}

type SocketReply = {
  removed?: boolean;
  ok: boolean;
  error?: string;
  roomCode?: string;
  hostToken?: string;
  studentId?: string;
  snapshot?: Snapshot;
};

function readJson<T>(key: string): T | null {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) as T : null;
  } catch {
    return null;
  }
}

function groupResponsesByQuestion(responses: HistoryDetail["responses"]) {
  const groups = new Map<number, { questionIndex: number; prompt: string; responses: HistoryDetail["responses"] }>();
  for (const response of responses) {
    if (!groups.has(response.questionIndex)) {
      groups.set(response.questionIndex, {
        questionIndex: response.questionIndex,
        prompt: response.prompt,
        responses: []
      });
    }
    groups.get(response.questionIndex)?.responses.push(response);
  }
  return [...groups.values()].sort((a, b) => a.questionIndex - b.questionIndex);
}

function toggleHistoryDetail(
  sessionId: string,
  details: Record<string, HistoryDetail>,
  setDetails: React.Dispatch<React.SetStateAction<Record<string, HistoryDetail>>>
) {
  if (details[sessionId]) {
    setDetails((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    return;
  }

  fetch(`/api/history/${sessionId}`)
    .then((response) => response.json())
    .then((data) => {
      if (data.session) {
        setDetails((current) => ({ ...current, [sessionId]: data.session }));
      }
    });
}

function toggleSelectedHistory(
  sessionId: string,
  selected: boolean,
  setSelected: React.Dispatch<React.SetStateAction<string[]>>
) {
  setSelected((current) => {
    if (selected) return current.includes(sessionId) ? current : [...current, sessionId];
    return current.filter((id) => id !== sessionId);
  });
}

function formatDateTime(value: string) {
  if (!value) return "";
  return new Intl.DateTimeFormat("zh-TW", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date(value));
}

function fetchHistory(setHistory: React.Dispatch<React.SetStateAction<{ enabled: boolean; sessions: HistorySession[] }>>) {
  fetch("/api/history")
    .then((response) => response.json())
    .then((data) => setHistory({ enabled: Boolean(data.enabled), sessions: data.sessions || [] }))
    .catch(() => setHistory({ enabled: false, sessions: [] }));
}

// ─── 分數加總 ────────────────────────────────────────────────────────────────

type AggregPlayer = {
  uid: string;
  namePerSession: Record<string, string>; // sessionId → 名字（空字串 = 未參加）
};

function initAggregPlayers(sessionIds: string[], details: Record<string, HistoryDetail>): AggregPlayer[] {
  const nameMap = new Map<string, Record<string, string>>();
  for (const sid of sessionIds) {
    for (const row of details[sid]?.summary || []) {
      if (!nameMap.has(row.studentName)) {
        nameMap.set(row.studentName, Object.fromEntries(sessionIds.map((id) => [id, ""])));
      }
      nameMap.get(row.studentName)![sid] = row.studentName;
    }
  }
  return [...nameMap.values()].map((namePerSession) => ({
    uid: Math.random().toString(36).slice(2),
    namePerSession: { ...namePerSession }
  }));
}

function AggregationPanel({ history }: { history: { enabled: boolean; sessions: HistorySession[] } }) {
  const [open, setOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [details, setDetails] = useState<Record<string, HistoryDetail>>({});
  const [loading, setLoading] = useState(false);
  const [players, setPlayers] = useState<AggregPlayer[]>([]);
  const [phase, setPhase] = useState<"select" | "map" | "results">("select");

  const todayStr = new Date().toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei" });

  const openPanel = () => {
    const todayIds = history.sessions
      .filter((s) => new Date(s.created_at).toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei" }) === todayStr)
      .map((s) => s.id);
    setSelectedIds(todayIds);
    setPhase("select");
    setPlayers([]);
    setOpen(true);
  };

  const confirmSelection = async () => {
    if (selectedIds.length === 0) return;
    setLoading(true);
    const toLoad = selectedIds.filter((id) => !details[id]);
    const freshDetails = { ...details };
    if (toLoad.length > 0) {
      const fetched = await Promise.all(
        toLoad.map((id) =>
          fetch(`/api/history/${id}`)
            .then((r) => r.json())
            .then((d) => ({ id, session: d.session as HistoryDetail | null }))
        )
      );
      for (const { id, session } of fetched) {
        if (session) freshDetails[id] = session;
      }
      setDetails(freshDetails);
    }
    setPlayers(initAggregPlayers(selectedIds, freshDetails));
    setLoading(false);
    setPhase("map");
  };

  const selectedSessions = selectedIds
    .map((id) => history.sessions.find((s) => s.id === id))
    .filter((s): s is HistorySession => Boolean(s));

  const updatePlayerName = (uid: string, sessionId: string, name: string) => {
    setPlayers((prev) =>
      prev.map((p) =>
        p.uid === uid ? { ...p, namePerSession: { ...p.namePerSession, [sessionId]: name } } : p
      )
    );
  };

  const addPlayer = () => {
    setPlayers((prev) => [
      ...prev,
      { uid: Math.random().toString(36).slice(2), namePerSession: Object.fromEntries(selectedIds.map((id) => [id, ""])) }
    ]);
  };

  const removePlayer = (uid: string) => {
    setPlayers((prev) => prev.filter((p) => p.uid !== uid));
  };

  const results = phase === "results"
    ? players
        .map((player) => {
          const displayName = Object.values(player.namePerSession).find((n) => n) || "(未命名)";
          let totalScore = 0;
          const perSession: Record<string, number | null> = {};
          for (const sid of selectedIds) {
            const name = player.namePerSession[sid];
            if (!name) { perSession[sid] = null; continue; }
            const row = details[sid]?.summary.find((r) => r.studentName === name);
            const score = row?.totalScore ?? 0;
            totalScore += score;
            perSession[sid] = score;
          }
          return { player, displayName, totalScore, perSession };
        })
        .sort((a, b) => b.totalScore - a.totalScore)
        .map((item, i) => ({ ...item, rank: i + 1 }))
    : [];

  if (!open) {
    return (
      <div className="aggr-trigger">
        <button className="secondary" onClick={openPanel} disabled={history.sessions.length === 0}>
          分數加總
        </button>
      </div>
    );
  }

  return (
    <div className="aggr-panel">
      <div className="aggr-header">
        <h3>分數加總</h3>
        <button className="secondary btn-sm" onClick={() => setOpen(false)}>關閉</button>
      </div>

      {phase === "select" && (
        <>
          <p className="hint">勾選要加總的場次（預設選今天）：</p>
          <div className="aggr-session-grid">
            {history.sessions.map((s) => {
              const isToday = new Date(s.created_at).toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei" }) === todayStr;
              return (
                <label key={s.id} className={`aggr-session-check ${isToday ? "today" : ""}`}>
                  <input
                    type="checkbox"
                    checked={selectedIds.includes(s.id)}
                    onChange={(e) =>
                      setSelectedIds((prev) =>
                        e.target.checked ? [...prev, s.id] : prev.filter((id) => id !== s.id)
                      )
                    }
                  />
                  <span>
                    <strong>{formatDateTime(s.created_at)}{isToday ? " 今天" : ""}</strong>
                    <span className="aggr-session-title">{s.quiz_title}</span>
                    <span className="aggr-session-meta">{s.summary?.length || 0} 人・{statusText(s.status)}</span>
                  </span>
                </label>
              );
            })}
          </div>
          <div className="actions">
            <button onClick={confirmSelection} disabled={selectedIds.length === 0 || loading}>
              {loading ? "載入中..." : `繼續（${selectedIds.length} 場）`}
            </button>
          </div>
        </>
      )}

      {phase === "map" && (
        <>
          <p className="hint">
            每一列代表同一個人。系統已依相同名字自動配對，名字不同的同學請手動選擇對應。
          </p>
          <div className="aggr-table-wrapper">
            <table className="aggr-table">
              <thead>
                <tr>
                  <th>玩家（顯示名稱）</th>
                  {selectedSessions.map((s) => (
                    <th key={s.id}>
                      {formatDateTime(s.created_at)}
                      <br />
                      <small>{s.quiz_title.slice(0, 14)}</small>
                    </th>
                  ))}
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {players.map((player, rowIndex) => {
                  const displayName = Object.values(player.namePerSession).find((n) => n) || `玩家 ${rowIndex + 1}`;
                  return (
                    <tr key={player.uid}>
                      <td className="aggr-player-name">{displayName}</td>
                      {selectedIds.map((sid) => (
                        <td key={sid}>
                          <select
                            value={player.namePerSession[sid] || ""}
                            onChange={(e) => updatePlayerName(player.uid, sid, e.target.value)}
                          >
                            <option value="">（未參加）</option>
                            {(details[sid]?.summary || []).map((r) => (
                              <option value={r.studentName} key={r.studentName}>
                                {r.studentName}
                              </option>
                            ))}
                          </select>
                        </td>
                      ))}
                      <td>
                        <button className="secondary btn-sm" onClick={() => removePlayer(player.uid)}>移除</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="actions">
            <button className="secondary" onClick={addPlayer}>+ 新增一列</button>
            <button onClick={() => setPhase("results")} disabled={players.length === 0}>計算排名</button>
            <button className="secondary" onClick={() => setPhase("select")}>重選場次</button>
          </div>
        </>
      )}

      {phase === "results" && (
        <>
          <div className="aggr-table-wrapper">
            <table className="aggr-table aggr-result-table">
              <thead>
                <tr>
                  <th>名次</th>
                  <th>姓名</th>
                  {selectedSessions.map((s) => (
                    <th key={s.id}>
                      {formatDateTime(s.created_at)}
                      <br />
                      <small>{s.quiz_title.slice(0, 14)}</small>
                    </th>
                  ))}
                  <th>合計</th>
                </tr>
              </thead>
              <tbody>
                {results.map((item) => (
                  <tr key={item.player.uid} className={item.rank <= 3 ? `aggr-rank-${item.rank}` : ""}>
                    <td className="aggr-rank-badge">#{item.rank}</td>
                    <td className="aggr-player-name">{item.displayName}</td>
                    {selectedIds.map((sid) => (
                      <td key={sid} className="aggr-score-cell">
                        {item.perSession[sid] !== null
                          ? item.perSession[sid]
                          : <span className="aggr-absent">—</span>}
                      </td>
                    ))}
                    <td className="aggr-total-score">{item.totalScore}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="actions">
            <button className="secondary" onClick={() => setPhase("map")}>重新配對</button>
            <button className="secondary" onClick={() => setPhase("select")}>重選場次</button>
          </div>
        </>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
