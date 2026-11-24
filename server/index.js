import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { Server } from "socket.io";
import { vocabularyReader, normalizeVocabularyLessons, alternateVocabularyDirections } from "./english-quest.js";
import { STUDENT_NAME_MAX_LENGTH, normalizeStudentName, truncateStudentName, validateStudentName } from "../shared/student-name.js";
import {
  deleteExpiredSessions,
  getSessionDetail,
  listSessions,
  persistenceEnabled,
  persistenceStatus,
  saveAnswer,
  saveSessionCreated,
  saveSessionStatus,
  saveStudent
} from "./persistence.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const quizzesDir = path.join(rootDir, "quizzes");
const clientDir = path.join(rootDir, "client");
const port = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === "production";
const teacherPassword = process.env.TEACHER_PASSWORD || "";

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const rooms = new Map();
const publicQuizTitle = "課堂即時問答";
const finishedRoomRetentionMs = Number(process.env.FINISHED_ROOM_RETENTION_MS || 2 * 60 * 60 * 1000);
const waitingRoomRetentionMs = Number(process.env.WAITING_ROOM_RETENTION_MS || 12 * 60 * 60 * 1000);
const roomCleanupIntervalMs = Number(process.env.ROOM_CLEANUP_INTERVAL_MS || 30 * 60 * 1000);
const autoRevealDelayMs = Number(process.env.AUTO_REVEAL_DELAY_MS || 3000);
const teacherMessageTtlMs = Number(process.env.TEACHER_MESSAGE_TTL_MS || 5 * 1000);
const reportReasons = new Set([
  "干擾課堂",
  "使用不當名稱或言語",
  "冒用他人姓名",
  "作弊或影響作答公平",
  "其他需要老師協助的情況"
]);
const historyRetentionDays = 5;
const historyCleanupIntervalMs = 6 * 60 * 60 * 1000;
const roomCleanupTimer = setInterval(cleanupRooms, roomCleanupIntervalMs);
roomCleanupTimer.unref?.();
const historyCleanupTimer = setInterval(cleanupHistory, historyCleanupIntervalMs);
historyCleanupTimer.unref?.();
void cleanupHistory();

app.use(express.json({ limit: "1mb" }));

app.get("/api/network-info", (_req, res) => {
  res.json({
    port,
    local: `http://localhost:${port}`,
    lan: getLanUrls(port)
  });
});

app.get("/api/quizzes", async (_req, res) => {
  try {
    const quizzes = await loadQuizList();
    res.json({ quizzes });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/quizzes/:quizId", async (req, res) => {
  try {
    const quiz = await loadQuizById(req.params.quizId);
    res.json({ quiz });
  } catch (error) {
    res.status(404).json({ error: error.message });
  }
});

app.get("/api/vocabulary/catalogue", async (_req, res) => {
  try { res.json(await vocabularyReader.catalogue()); }
  catch (error) { res.status(503).json({ error: error.message }); }
});

app.get("/api/vocabulary/preview", async (req, res) => {
  try {
    const lessons = typeof req.query.lessons === "string" && req.query.lessons
      ? req.query.lessons.split(",").map(Number) : [];
    res.json({ quiz: await vocabularyReader.quiz(lessons) });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.get("/api/persistence/status", (_req, res) => {
  res.json(persistenceStatus);
});

app.get("/api/auth/status", (_req, res) => {
  res.json({ teacherPasswordRequired: Boolean(teacherPassword) });
});

app.post("/api/auth/teacher", (req, res) => {
  if (!teacherPassword) {
    res.json({ ok: true });
    return;
  }
  if (req.body?.password === teacherPassword) {
    res.json({ ok: true });
    return;
  }
  res.status(401).json({ ok: false, error: "老師密碼錯誤。" });
});

app.get("/api/history", async (_req, res) => {
  try {
    await cleanupHistory();
    res.json({ ...persistenceStatus, sessions: await listSessions() });
  } catch (error) {
    res.status(500).json({ ...persistenceStatus, error: error.message, sessions: [] });
  }
});

app.get("/api/history/:sessionId", async (req, res) => {
  try {
    const session = await getSessionDetail(req.params.sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    res.json({ session });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

io.on("connection", (socket) => {
  socket.on("host:createRoom", async ({ quizIds, quizId, questionCount, vocabularyLessons }, callback) => {
    try {
      const lessons = normalizeVocabularyLessons(vocabularyLessons);
      const selectedIds = normalizeQuizIds(quizIds, quizId, lessons.length > 0);
      const quizzes = await Promise.all(selectedIds.map((id) => loadQuizById(id)));
      if (lessons.length) quizzes.push(await vocabularyReader.quiz(lessons));
      const quiz = combineQuizzes(quizzes);
      const room = createRoom(selectQuestionsForSession(quiz, questionCount));
      void saveSessionCreated(room);
      attachHostSocket(room, socket);
      callback?.({
        ok: true,
        roomCode: room.code,
        hostToken: room.hostToken,
        snapshot: buildHostSnapshot(room)
      });
      broadcastRoom(room);
    } catch (error) {
      callback?.({ ok: false, error: error.message });
    }
  });

  socket.on("host:createReviewRoom", async ({ sessionIds }, callback) => {
    try {
      const sessions = await Promise.all((Array.isArray(sessionIds) ? sessionIds : []).map((id) => getSessionDetail(id)));
      const validSessions = sessions.filter(Boolean);
      if (validSessions.length === 0) {
        callback?.({ ok: false, error: "請先勾選至少一個歷史場次。" });
        return;
      }
      const quiz = buildReviewQuiz(validSessions);
      if (quiz.questions.length === 0) {
        callback?.({ ok: false, error: "勾選的場次沒有可重練的錯題。" });
        return;
      }
      const room = createRoom(selectQuestionsForSession(quiz, "all"));
      void saveSessionCreated(room);
      attachHostSocket(room, socket);
      callback?.({
        ok: true,
        roomCode: room.code,
        hostToken: room.hostToken,
        snapshot: buildHostSnapshot(room)
      });
      broadcastRoom(room);
    } catch (error) {
      callback?.({ ok: false, error: error.message });
    }
  });

  socket.on("host:resume", ({ roomCode, hostToken }, callback) => {
    const room = getRoom(roomCode);
    if (!room || room.hostToken !== hostToken) {
      callback?.({ ok: false, error: "找不到房間，或老師權限已失效。" });
      return;
    }
    attachHostSocket(room, socket);
    callback?.({ ok: true, snapshot: buildHostSnapshot(room) });
    broadcastRoom(room);
  });

  socket.on("host:leaveRoom", ({ roomCode, hostToken }, callback) => {
    const room = getAuthorizedRoom(roomCode, hostToken);
    if (!room) return callback?.({ ok: false });
    if (room.hostSocketId === socket.id) {
      room.hostSocketId = null;
    }
    if (socket.data.hostRoomCode === room.code) {
      delete socket.data.hostRoomCode;
    }
    socket.leave(roomChannel(room.code));
    callback?.({ ok: true });
  });

  socket.on("host:startGame", ({ roomCode, hostToken }, callback) => {
    const room = getAuthorizedRoom(roomCode, hostToken);
    attachHostSocket(room, socket);
    if (!room) return callback?.({ ok: false, error: "老師權限無效。" });
    if (room.students.size === 0) return callback?.({ ok: false, error: "目前沒有學生加入。" });
    startQuestion(room, 0);
    callback?.({ ok: true });
  });

  socket.on("host:closeQuestion", ({ roomCode, hostToken }, callback) => {
    const room = getAuthorizedRoom(roomCode, hostToken);
    attachHostSocket(room, socket);
    if (!room) return callback?.({ ok: false, error: "老師權限無效。" });
    closeQuestion(room);
    callback?.({ ok: true });
  });

  socket.on("host:nextQuestion", ({ roomCode, hostToken, expectedQuestionIndex }, callback) => {
    const room = getAuthorizedRoom(roomCode, hostToken);
    if (!room) return callback?.({ ok: false, error: "老師權限無效。" });
    if (room.status !== "results" || (expectedQuestionIndex !== undefined && expectedQuestionIndex !== room.currentQuestionIndex)) {
      socket.emit("host:update", buildHostSnapshot(room));
      return callback?.({ ok: false, error: "題目狀態已更新，請依目前畫面操作。" });
    }
    const nextIndex = room.currentQuestionIndex + 1;
    if (nextIndex >= room.quiz.questions.length) {
      return callback?.({ ok: false, error: "已經是最後一題，請按「結束遊戲」。" });
    }
    attachHostSocket(room, socket);
    startQuestion(room, nextIndex);
    callback?.({ ok: true });
  });

  socket.on("host:endGame", ({ roomCode, hostToken }, callback) => {
    const room = getAuthorizedRoom(roomCode, hostToken);
    attachHostSocket(room, socket);
    if (!room) return callback?.({ ok: false, error: "老師權限無效。" });
    finishRoom(room);
    callback?.({ ok: true });
  });

  socket.on("host:renameStudent", ({ roomCode, hostToken, studentId, newName }, callback) => {
    const room = getAuthorizedRoom(roomCode, hostToken);
    if (!room) return callback?.({ ok: false, error: "老師權限無效。" });
    const student = room.students.get(studentId);
    if (!student) return callback?.({ ok: false, error: "找不到這位學生。" });
    const nameError = validateStudentName(newName);
    if (nameError) return callback?.({ ok: false, error: nameError });
    const cleanName = normalizeStudentName(newName);
    student.name = uniqueStudentName(room, cleanName, studentId);
    broadcastRoom(room);
    callback?.({ ok: true });
  });

  socket.on("host:kickStudent", ({ roomCode, hostToken, studentId }, callback) => {
    const room = getAuthorizedRoom(roomCode, hostToken);
    if (!room) return callback?.({ ok: false, error: "老師權限無效。" });
    const student = room.students.get(studentId);
    if (!student) return callback?.({ ok: false, error: "找不到這位學生。" });
    room.kickedStudentIds.add(studentId);
    room.students.delete(studentId);
    room.questionParticipantIds.delete(studentId);
    const studentSocket = io.sockets.sockets.get(student.socketId);
    if (studentSocket) {
      studentSocket.emit("student:removed", { error: "老師已將此帳號移出本場。需要參加時，請確認後重新加入。" });
      detachStudentSocket(studentSocket);
    }
    scheduleAutoRevealIfReady(room);
    void saveSessionStatus(room);
    broadcastRoom(room);
    callback?.({ ok: true });
  });

  socket.on("host:checkConnections", async ({ roomCode, hostToken }, callback) => {
    const room = getAuthorizedRoom(roomCode, hostToken);
    if (!room) return callback?.({ ok: false, error: "老師權限無效。" });
    // 分享同一次檢查，避免連按造成多組探測互相覆寫。
    room.connectionCheck ??= checkStudentConnections(room).finally(() => { room.connectionCheck = null; });
    await room.connectionCheck;
    callback?.({ ok: true, snapshot: buildHostSnapshot(room) });
  });

  socket.on("host:sendStudentMessage", ({ roomCode, hostToken, studentId, text }, callback) => {
    const room = getAuthorizedRoom(roomCode, hostToken);
    if (!room) return callback?.({ ok: false, error: "老師權限無效。" });
    const student = room.students.get(studentId);
    if (!student) return callback?.({ ok: false, error: "找不到這位學生。" });
    const cleanText = normalizeTeacherMessage(text);
    if (!cleanText) return callback?.({ ok: false, error: "請輸入留言內容。" });

    room.teacherMessages.push({
      id: crypto.randomUUID(),
      targetStudentId: student.id,
      targetName: student.name,
      text: cleanText,
      sentAt: Date.now(),
      seenAt: null
    });
    room.teacherMessages = room.teacherMessages.slice(-100);
    broadcastRoom(room);
    callback?.({ ok: true });
  });

  socket.on("student:join", ({ roomCode, name, studentId }, callback) => {
    const room = getRoom(roomCode);
    if (!room) return callback?.({ ok: false, error: "找不到這個房間代碼。" });
    if (room.kickedStudentIds.has(studentId)) {
      return callback?.({ ok: false, removed: true, error: "此帳號已被老師移出，請確認後重新加入。" });
    }
    // 相同連線重送加入請求時沿用帳號，即使第一次回覆仍在路上。
    let student = socket.data.roomCode === room.code ? room.students.get(socket.data.studentId) : null;
    student ??= studentId ? room.students.get(studentId) : null;
    // 重連只恢復既有帳號，不改姓名；舊頁面保存的長名不能阻止學生回來作答。
    if (!student) {
      const nameError = validateStudentName(name);
      if (nameError) return callback?.({ ok: false, error: nameError });
    }
    if (socket.data.roomCode && (socket.data.roomCode !== room.code || socket.data.studentId !== student?.id)) {
      detachStudentSocket(socket);
    }
    if (student) {
      const previousSocket = io.sockets.sockets.get(student.socketId);
      if (previousSocket && previousSocket.id !== socket.id) {
        previousSocket.emit("student:removed", { error: "此帳號已在另一個頁面連線，請使用新頁面繼續作答。" });
        detachStudentSocket(previousSocket);
      }
      student.socketId = socket.id;
      student.connected = true;
    } else {
      const id = crypto.randomUUID();
      student = {
        id,
        name: uniqueStudentName(room, normalizeStudentName(name)),
        socketId: socket.id,
        connected: true,
        totalScore: 0,
        answers: new Map()
      };
      room.students.set(id, student);
    }
    void saveStudent(room, student);

    socket.join(roomChannel(room.code));
    socket.data.roomCode = room.code;
    socket.data.studentId = student.id;
    student.connectionVersion = (student.connectionVersion || 0) + 1;
    if (room.status === "question") {
      room.questionParticipantIds.add(student.id);
      scheduleAutoRevealIfReady(room);
    }
    callback?.({ ok: true, studentId: student.id, snapshot: buildStudentSnapshot(room, student.id) });
    broadcastRoom(room);
  });

  socket.on("student:viewTeacherMessages", ({ roomCode, studentId, messageIds }, callback) => {
    const room = getRoom(roomCode);
    const student = room?.students.get(studentId);
    if (!room || !student || socket.data.studentId !== student.id || socket.data.roomCode !== room.code) {
      return callback?.({ ok: false, error: "學生或房間不存在。" });
    }

    const viewedIds = new Set(Array.isArray(messageIds) ? messageIds.filter((id) => typeof id === "string") : []);
    const seenAt = Date.now();
    const newlySeenMessages = room.teacherMessages.filter((message) => {
      if (message.targetStudentId !== student.id || message.seenAt || !viewedIds.has(message.id)) return false;
      message.seenAt = seenAt;
      return true;
    });

    for (const message of newlySeenMessages) {
      scheduleTeacherMessageExpiration(room, message);
    }
    if (newlySeenMessages.length > 0) broadcastRoom(room);
    callback?.({ ok: true });
  });

  socket.on("student:report", ({ roomCode, studentId, targetId, reason }, callback) => {
    const room = getRoom(roomCode);
    const reporter = room?.students.get(studentId);
    const target = room?.students.get(targetId);
    if (!room || !reporter || !target) return callback?.({ ok: false, error: "無效的檢舉。" });
    if (socket.data.studentId !== reporter.id || socket.data.roomCode !== room.code) {
      return callback?.({ ok: false, error: "學生或房間不存在。" });
    }
    if (room.status !== "finished") return callback?.({ ok: false, error: "課堂結束後才能檢舉。" });
    if (studentId === targetId) return callback?.({ ok: false, error: "不能檢舉自己。" });
    if (reporter.reportedStudentId) return callback?.({ ok: false, error: "每位學生每場只能檢舉一次。" });
    const cleanReason = typeof reason === "string" ? reason.trim() : "";
    if (!reportReasons.has(cleanReason)) return callback?.({ ok: false, error: "請選擇有效的檢舉原因。" });
    reporter.reportedStudentId = targetId;
    room.reports.push({
      reporterName: reporter.name,
      targetName: target.name,
      reason: cleanReason,
      reportedAt: Date.now()
    });
    callback?.({ ok: true });
    broadcastRoom(room);
  });

  socket.on("student:answer", ({ roomCode, studentId, selectedIndex }, callback) => {
    const room = getRoom(roomCode);
    const student = room?.students.get(studentId);
    if (!room || !student) return callback?.({ ok: false, error: "學生或房間不存在。" });
    if (student.socketId !== socket.id || socket.data.studentId !== student.id || socket.data.roomCode !== room.code) {
      return callback?.({ ok: false, error: "連線已變更，請重新加入。" });
    }
    if (room.status !== "question") return callback?.({ ok: false, error: "目前不能作答。" });
    if (student.answers.has(room.currentQuestionIndex)) return callback?.({ ok: false, error: "你已經作答過了。" });
    const question = room.quiz.questions[room.currentQuestionIndex];
    if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= question.options.length) {
      return callback?.({ ok: false, error: "選項無效。" });
    }

    const now = Date.now();
    const totalMs = getQuestionLimitMs(room, room.currentQuestionIndex);
    const responseMs = Math.max(0, now - room.questionStartedAt);
    const remainingMs = Math.max(0, room.questionEndsAt - now);
    const isCorrect = selectedIndex === question.answerIndex;
    const score = isCorrect ? Math.round(1000 * (0.5 + 0.5 * (remainingMs / totalMs))) : 0;

    student.answers.set(room.currentQuestionIndex, {
      selectedIndex,
      isCorrect,
      responseMs,
      score,
      answeredAt: now
    });
    void saveAnswer(room, student, room.currentQuestionIndex, student.answers.get(room.currentQuestionIndex));
    callback?.({ ok: true, snapshot: buildStudentSnapshot(room, student.id) });
    scheduleAutoRevealIfReady(room);
    broadcastRoom(room);
  });

  socket.on("display:join", ({ roomCode }, callback) => {
    const room = getRoom(roomCode);
    if (!room) return callback?.({ ok: false, error: "找不到這個房間代碼。" });
    socket.join(roomChannel(room.code));
    callback?.({ ok: true, snapshot: buildDisplaySnapshot(room) });
  });

  socket.on("disconnect", () => {
    const { roomCode, studentId } = socket.data;
    const room = getRoom(roomCode);
    const student = room?.students.get(studentId);
    if (student && student.socketId === socket.id) {
      student.connected = false;
      broadcastRoom(room);
    }
    const hostRoom = getRoom(socket.data.hostRoomCode);
    if (hostRoom?.hostSocketId === socket.id) {
      hostRoom.hostSocketId = null;
    }
  });
});

if (isProduction) {
  const distDir = path.join(clientDir, "dist");
  app.use(express.static(distDir));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(distDir, "index.html"));
  });
} else {
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    root: clientDir,
    server: { middlewareMode: true },
    appType: "spa"
  });
  app.use(vite.middlewares);
}

server.listen(port, "0.0.0.0", () => {
  const lanUrls = getLanUrls(port);
  console.log("");
  console.log("課堂即時問答系統已啟動");
  console.log(`老師頁面: http://localhost:${port}/host-teacher-panel`);
  console.log(`學生本機測試: http://localhost:${port}/join`);
  if (lanUrls.length > 0) {
    console.log("手機測試網址:");
    for (const url of lanUrls) {
      console.log(`  ${url}/join`);
    }
  } else {
    console.log("未偵測到區網 IPv4。請確認 Wi-Fi 或網路介面。");
  }
  console.log("");
  console.log(`Supabase history: ${persistenceEnabled ? "enabled" : "disabled (set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY)"}`);
});

async function loadQuizList() {
  const files = await fs.readdir(quizzesDir);
  const quizzes = [];
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    const raw = await fs.readFile(path.join(quizzesDir, file), "utf8");
    const quiz = validateQuiz(JSON.parse(raw), file);
    quizzes.push({
      id: quiz.id,
      title: quiz.title,
      date: quiz.date,
      questionCount: quiz.questions.length,
      defaultTimeLimitSec: quiz.defaultTimeLimitSec,
      file
    });
  }
  return quizzes.sort((a, b) => `${b.date}-${b.title}`.localeCompare(`${a.date}-${a.title}`));
}

async function loadQuizById(quizId) {
  const files = await fs.readdir(quizzesDir);
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    const raw = await fs.readFile(path.join(quizzesDir, file), "utf8");
    const quiz = validateQuiz(JSON.parse(raw), file);
    if (quiz.id === quizId) return quiz;
  }
  throw new Error("找不到指定的測驗。");
}

function normalizeQuizIds(quizIds, legacyQuizId, allowEmpty = false) {
  const requestedIds = Array.isArray(quizIds) ? quizIds : [legacyQuizId];
  const uniqueIds = [...new Set(requestedIds.filter((id) => typeof id === "string" && id.trim()))];
  if (uniqueIds.length === 0 && !allowEmpty) throw new Error("請先勾選至少一個題庫或單字課次。");
  return uniqueIds;
}

function combineQuizzes(quizzes) {
  if (quizzes.length === 1) return quizzes[0];

  const latestDate = quizzes.map((quiz) => quiz.date).sort().at(-1);
  const sourceTitles = quizzes.map((quiz) => quiz.title);
  const mixedId = crypto.createHash("sha256")
    .update(quizzes.map((quiz) => quiz.id).sort().join("|"))
    .digest("hex")
    .slice(0, 12);

  return {
    id: `mixed-${mixedId}`,
    title: `混合題庫（${quizzes.length} 份）｜${sourceTitles.join("、")}`,
    date: latestDate,
    defaultTimeLimitSec: 20,
    questions: shuffleArray(
      quizzes.flatMap((quiz) =>
        quiz.questions.map((question) => ({
          ...question,
          timeLimitSec: question.timeLimitSec || quiz.defaultTimeLimitSec
        }))
      )
    )
  };
}

function validateQuiz(quiz, source) {
  if (!quiz || typeof quiz !== "object") throw new Error(`${source}: JSON 格式錯誤。`);
  if (!quiz.id || !quiz.title || !quiz.date) throw new Error(`${source}: 缺少 id/title/date。`);
  if (!Number.isInteger(quiz.defaultTimeLimitSec) || quiz.defaultTimeLimitSec <= 0) {
    throw new Error(`${source}: defaultTimeLimitSec 必須是正整數。`);
  }
  if (!Array.isArray(quiz.questions) || quiz.questions.length === 0) {
    throw new Error(`${source}: questions 必須有至少一題。`);
  }
  quiz.questions.forEach((question, index) => {
    if (!question.prompt || !Array.isArray(question.options) || question.options.length < 2 || question.options.length > 5) {
      throw new Error(`${source}: 第 ${index + 1} 題必須有 prompt 和 2-5 個 options。`);
    }
    if (!Number.isInteger(question.answerIndex) || question.answerIndex < 0 || question.answerIndex >= question.options.length) {
      throw new Error(`${source}: 第 ${index + 1} 題 answerIndex 必須在 options 範圍內。`);
    }
    if (question.timeLimitSec !== undefined && (!Number.isInteger(question.timeLimitSec) || question.timeLimitSec <= 0)) {
      throw new Error(`${source}: 第 ${index + 1} 題 timeLimitSec 必須是正整數。`);
    }
  });
  return quiz;
}

function createRoom(quiz) {
  // 避免字母與數字外形混淆（包含 E、I、L、O、0、1）。
  const alphabet = "ACFHJKMNPRTUVWXY234679";
  let code = "";
  do {
    code = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
  } while (rooms.has(code));
  const room = {
    code,
    sessionId: crypto.randomUUID(),
    hostToken: crypto.randomUUID(),
    quiz,
    status: "waiting",
    currentQuestionIndex: -1,
    questionStartedAt: null,
    questionEndsAt: null,
    questionParticipantIds: new Set(),
    timer: null,
    autoRevealTimer: null,
    autoRevealEndsAt: null,
    students: new Map(),
    kickedStudentIds: new Set(),
    reports: [],
    teacherMessages: [],
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    summaryRowsBuilder: buildSummaryRows,
    responseRowsBuilder: buildResponseRows
  };
  rooms.set(code, room);
  return room;
}

function selectQuestionsForSession(quiz, requestedQuestionCount) {
  const questionLimit = normalizeQuestionLimit(requestedQuestionCount);
  const prepareQuestion = (question) => shuffleQuestionOptions(question);
  if (!Number.isInteger(questionLimit) || questionLimit <= 0) {
    return {
      ...quiz,
      questions: alternateVocabularyDirections(quiz.questions).map(prepareQuestion)
    };
  }

  const selectedQuestions = [];
  while (selectedQuestions.length < questionLimit) {
    let shuffledRound = shuffleArray(quiz.questions);
    if (
      selectedQuestions.length > 0
      && shuffledRound.length > 1
      && shuffledRound[0] === selectedQuestions.at(-1)
    ) {
      shuffledRound = [...shuffledRound.slice(1), shuffledRound[0]];
    }
    const remainingCount = questionLimit - selectedQuestions.length;
    selectedQuestions.push(...shuffledRound.slice(0, remainingCount));
  }

  return {
    ...quiz,
    questions: alternateVocabularyDirections(selectedQuestions).map(prepareQuestion)
  };
}

function buildReviewQuiz(sessions) {
  const questionMap = new Map();
  for (const session of sessions) {
    const summaryCount = Math.max(...(session.summary || []).map((row) => Number(row.totalQuestions) || 0), 0);
    const totalStudents = Math.max((session.summary || []).length, 0);
    const responsesByQuestion = new Map();
    for (const response of session.responses || []) {
      if (!responsesByQuestion.has(response.questionIndex)) responsesByQuestion.set(response.questionIndex, []);
      responsesByQuestion.get(response.questionIndex).push(response);
    }
    for (const [questionIndex, responses] of responsesByQuestion.entries()) {
      const first = responses[0];
      const correctResponse = responses.find((response) => response.correctIndex !== undefined) || first;
      const answered = responses.length;
      const wrongAnswers = responses.filter((response) => !response.isCorrect).length;
      const unanswered = Math.max(0, totalStudents - answered);
      const mistakeCount = wrongAnswers + unanswered;
      if (mistakeCount <= 0) continue;

      const key = first.prompt;
      const existing = questionMap.get(key);
      const options = buildReviewOptions(responses, correctResponse);
      if (options.length < 2 || options.length > 5) continue;
      const question = {
        prompt: first.prompt,
        options,
        answerIndex: correctResponse.correctIndex,
        explanation: `錯題重練：這題在先前場次共有 ${mistakeCount} 人答錯或未作答。`
      };
      if (existing) {
        existing.mistakeCount += mistakeCount;
        existing.appearances += 1;
      } else {
        questionMap.set(key, {
          question,
          mistakeCount,
          appearances: 1,
          sourceQuestionIndex: questionIndex,
          sourceTotalQuestions: summaryCount
        });
      }
    }
  }

  const selected = [...questionMap.values()]
    .sort((a, b) => b.mistakeCount - a.mistakeCount || a.sourceQuestionIndex - b.sourceQuestionIndex)
    .slice(0, 10)
    .map((entry) => ({
      ...entry.question,
      explanation: `${entry.question.explanation}（累計 ${entry.appearances} 場）`
    }));

  const now = new Date();
  const title = sessions.length === 1
    ? `錯題重練｜${sessions[0].quiz_title}`
    : `錯題重練｜${sessions.length} 場整合`;

  return {
    id: `review-${now.getTime()}`,
    title,
    date: now.toISOString().slice(0, 10),
    defaultTimeLimitSec: 20,
    questions: selected
  };
}

function buildReviewOptions(responses, correctResponse) {
  if (Array.isArray(correctResponse.options) && correctResponse.options.length >= 2 && correctResponse.options.length <= 5) {
    return correctResponse.options;
  }
  const options = [];
  const correctText = correctResponse.correctText || responses.find((response) => response.selectedIndex === response.correctIndex)?.selectedText;
  if (correctText) {
    options[correctResponse.correctIndex] = correctText;
  }
  for (const response of responses) {
    if (response.selectedText && options[response.selectedIndex] === undefined) {
      options[response.selectedIndex] = response.selectedText;
    }
  }
  const completeOptions = options.filter((option) => option !== undefined);
  return options.length === completeOptions.length && completeOptions.length >= 2 && completeOptions.length <= 5 ? options : [];
}

function shuffleQuestionOptions(question) {
  const optionEntries = question.options.map((option, index) => ({
    option,
    originalIndex: index
  }));
  const shuffledOptions = shuffleArray(optionEntries);
  return {
    ...question,
    options: shuffledOptions.map((entry) => entry.option),
    answerIndex: shuffledOptions.findIndex((entry) => entry.originalIndex === question.answerIndex)
  };
}

function normalizeQuestionLimit(requestedQuestionCount) {
  if (requestedQuestionCount === "all") return Number.POSITIVE_INFINITY;
  const parsed = Number(requestedQuestionCount || process.env.QUIZ_QUESTION_LIMIT || 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 10;
}

function shuffleArray(items) {
  const shuffled = [...items];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = crypto.randomInt(index + 1);
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

function startQuestion(room, index) {
  clearRoomTimer(room);
  room.status = "question";
  room.currentQuestionIndex = index;
  room.questionStartedAt = Date.now();
  room.questionEndsAt = room.questionStartedAt + getQuestionLimitMs(room, index);
  room.questionParticipantIds = new Set([...room.students.keys()]);
  room.autoRevealEndsAt = null;
  room.timer = setTimeout(() => closeQuestion(room), getQuestionLimitMs(room, index));
  void saveSessionStatus(room);
  broadcastRoom(room);
}

function closeQuestion(room) {
  if (room.status !== "question") return;
  clearRoomTimer(room);
  room.status = "results";
  awardQuestionScores(room);
  void saveSessionStatus(room);
  broadcastRoom(room);
}

function finishRoom(room) {
  clearRoomTimer(room);
  awardQuestionScores(room);
  room.status = "finished";
  room.finishedAt = Date.now();
  void saveSessionStatus(room);
  broadcastRoom(room);
}

function clearRoomTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  if (room.autoRevealTimer) clearTimeout(room.autoRevealTimer);
  room.timer = null;
  room.autoRevealTimer = null;
  room.autoRevealEndsAt = null;
}

function scheduleAutoRevealIfReady(room) {
  if (room.status !== "question") return;
  if (!allParticipantsAnswered(room)) {
    if (room.autoRevealTimer) {
      clearTimeout(room.autoRevealTimer);
      room.autoRevealTimer = null;
      room.autoRevealEndsAt = null;
      // 倒數中有新學生加入時，恢復這題原本的截止時間。
      room.timer = setTimeout(() => closeQuestion(room), Math.max(0, room.questionEndsAt - Date.now()));
    }
    return;
  }
  if (room.autoRevealTimer) return;

  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
  room.autoRevealEndsAt = Date.now() + autoRevealDelayMs;
  room.autoRevealTimer = setTimeout(() => {
    if (allParticipantsAnswered(room)) closeQuestion(room);
    else scheduleAutoRevealIfReady(room);
  }, autoRevealDelayMs);
}

function allParticipantsAnswered(room) {
  return room.questionParticipantIds.size > 0 && [...room.questionParticipantIds].every((id) =>
    room.students.get(id)?.answers.has(room.currentQuestionIndex)
  );
}

function detachStudentSocket(socket) {
  const room = getRoom(socket.data.roomCode);
  const student = room?.students.get(socket.data.studentId);
  if (student?.socketId === socket.id) {
    student.connected = false;
    student.socketId = null;
  }
  if (room) socket.leave(roomChannel(room.code));
  delete socket.data.roomCode;
  delete socket.data.studentId;
  if (room) broadcastRoom(room);
}

async function checkStudentConnections(room) {
  await Promise.all([...room.students.values()].map(async (student) => {
    const socketId = student.socketId;
    const connectionVersion = student.connectionVersion;
    const studentSocket = io.sockets.sockets.get(socketId);
    let connected = false;
    if (studentSocket?.connected) {
      connected = await new Promise((resolve) => {
        studentSocket.timeout(3000).emit("student:checkConnection", { roomCode: room.code, studentId: student.id }, (error, reply) => {
          resolve(!error && reply?.ok === true);
        });
      });
    }
    // 探測期間若重新連線或已被踢除，不使用舊連線的結果。
    if (room.students.get(student.id) === student && student.socketId === socketId && student.connectionVersion === connectionVersion) {
      student.connected = connected && Boolean(io.sockets.sockets.get(socketId)?.connected);
    }
  }));
  broadcastRoom(room);
}

function broadcastRoom(room) {
  io.to(roomChannel(room.code)).emit("room:update", buildDisplaySnapshot(room));
  for (const student of room.students.values()) {
    if (student.socketId) io.to(student.socketId).emit("student:update", buildStudentSnapshot(room, student.id));
  }
  if (room.hostSocketId) {
    io.to(room.hostSocketId).emit("host:update", buildHostSnapshot(room));
  }
}

function attachHostSocket(room, socket) {
  if (!room) return;
  const previousRoomCode = socket.data.hostRoomCode;
  if (previousRoomCode && previousRoomCode !== room.code) {
    const previousRoom = getRoom(previousRoomCode);
    if (previousRoom?.hostSocketId === socket.id) {
      previousRoom.hostSocketId = null;
    }
    socket.leave(roomChannel(previousRoomCode));
  }
  room.hostSocketId = socket.id;
  socket.data.hostRoomCode = room.code;
  socket.join(roomChannel(room.code));
}

function buildHostSnapshot(room) {
  return {
    ...buildDisplaySnapshot(room, true),
    hostToken: room.hostToken,
    reports: room.reports,
    teacherMessages: getActiveTeacherMessages(room),
    questionResults: room.status === "results" || room.status === "finished" ? buildQuestionResults(room) : undefined
  };
}

function buildDisplaySnapshot(room, revealQuizMetadata = false) {
  const currentQuestion = getCurrentQuestion(room);
  const questionRemainingMs = room.status === "question" ? Math.max(0, room.questionEndsAt - Date.now()) : 0;
  const autoRevealRemainingMs = room.status === "question" && room.autoRevealEndsAt ? Math.max(0, room.autoRevealEndsAt - Date.now()) : 0;
  return {
    roomCode: room.code,
    status: room.status,
    quiz: {
      id: revealQuizMetadata ? room.quiz.id : "classroom-quiz",
      title: revealQuizMetadata ? room.quiz.title : publicQuizTitle,
      date: revealQuizMetadata ? room.quiz.date : "",
      questionCount: room.quiz.questions.length
    },
    currentQuestionIndex: room.currentQuestionIndex,
    timeRemainingMs: autoRevealRemainingMs > 0 ? autoRevealRemainingMs : questionRemainingMs,
    questionTimeLimitMs: currentQuestion && room.currentQuestionIndex >= 0 ? getQuestionLimitMs(room, room.currentQuestionIndex) : 0,
    autoRevealRemainingMs,
    autoRevealDelayMs,
    question: currentQuestion
      ? {
          prompt: currentQuestion.prompt,
          options: currentQuestion.options,
          answerIndex: room.status === "results" || room.status === "finished" ? currentQuestion.answerIndex : null,
          explanation: room.status === "results" || room.status === "finished" ? currentQuestion.explanation || "" : ""
        }
      : null,
    students: [...room.students.values()].map((student) => ({
      id: student.id,
      name: student.name,
      connected: student.connected,
      totalScore: student.totalScore,
      answeredCurrent: room.currentQuestionIndex >= 0 && student.answers.has(room.currentQuestionIndex)
    })),
    ranking: buildRanking(room),
    stats: buildQuestionStats(room)
  };
}

function buildStudentSnapshot(room, studentId) {
  const base = buildDisplaySnapshot(room);
  const student = room.students.get(studentId);
  const answer = student?.answers.get(room.currentQuestionIndex);
  return {
    ...base,
    teacherMessages: getActiveTeacherMessages(room).filter((message) => message.targetStudentId === studentId),
    wrongAnswers: room.status === "finished" && student ? buildStudentWrongAnswers(room, student) : undefined,
    me: student
      ? {
          id: student.id,
          name: student.name,
          totalScore: student.totalScore,
          selectedIndex: answer?.selectedIndex ?? null,
          answeredCurrent: Boolean(answer),
          reportedStudentId: student.reportedStudentId ?? null
        }
      : null
  };
}

function getActiveTeacherMessages(room) {
  const expirationTime = Date.now() - teacherMessageTtlMs;
  return room.teacherMessages.filter((message) => !message.seenAt || message.seenAt > expirationTime);
}

function scheduleTeacherMessageExpiration(room, message) {
  const remainingMs = Math.max(0, message.seenAt + teacherMessageTtlMs - Date.now());
  const expirationTimer = setTimeout(() => {
    if (rooms.get(room.code) !== room) return;
    const activeMessages = getActiveTeacherMessages(room);
    if (activeMessages.length === room.teacherMessages.length) return;
    room.teacherMessages = activeMessages;
    broadcastRoom(room);
  }, remainingMs);
  expirationTimer.unref?.();
}

function getCurrentQuestion(room) {
  if (room.currentQuestionIndex < 0) return null;
  return room.quiz.questions[room.currentQuestionIndex] ?? null;
}

function buildQuestionStats(room) {
  if (room.currentQuestionIndex < 0) return null;
  const question = room.quiz.questions[room.currentQuestionIndex];
  const counts = question.options.map(() => 0);
  let answered = 0;
  let correct = 0;
  for (const student of room.students.values()) {
    const answer = student.answers.get(room.currentQuestionIndex);
    if (!answer) continue;
    answered += 1;
    if (counts[answer.selectedIndex] !== undefined) counts[answer.selectedIndex] += 1;
    if (answer.isCorrect) correct += 1;
  }
  return {
    optionCounts: counts,
    answered,
    unanswered: Math.max(0, room.students.size - answered),
    correct
  };
}

function awardQuestionScores(room) {
  if (room.currentQuestionIndex < 0) return;
  for (const student of room.students.values()) {
    const answer = student.answers.get(room.currentQuestionIndex);
    if (!answer || answer.scoreAwarded) continue;
    answer.scoreAwarded = true;
    if (answer.score > 0) {
      student.totalScore += answer.score;
      void saveStudent(room, student);
    }
  }
}

function buildQuestionResults(room) {
  return [...room.students.values()].map((student) => {
    const answer = student.answers.get(room.currentQuestionIndex);
    return {
      id: student.id,
      name: student.name,
      selectedIndex: answer?.selectedIndex ?? null,
      outcome: !answer ? "unanswered" : answer.isCorrect ? "correct" : "wrong"
    };
  });
}

function buildStudentWrongAnswers(room, student) {
  if (room.currentQuestionIndex < 0) return [];
  return room.quiz.questions
    .slice(0, room.currentQuestionIndex + 1)
    .map((question, questionIndex) => {
      const answer = student.answers.get(questionIndex);
      if (answer?.isCorrect) return null;
      return {
        questionIndex,
        prompt: question.prompt,
        options: question.options,
        selectedIndex: answer?.selectedIndex ?? null,
        correctIndex: question.answerIndex,
        explanation: question.explanation || ""
      };
    })
    .filter(Boolean);
}

function buildRanking(room) {
  return [...room.students.values()]
    .map((student) => ({
      id: student.id,
      name: student.name,
      totalScore: student.totalScore,
      correctCount: [...student.answers.values()].filter((answer) => answer.isCorrect).length,
      avgResponseMs: average([...student.answers.values()].map((answer) => answer.responseMs))
    }))
    .sort((a, b) => b.totalScore - a.totalScore || a.avgResponseMs - b.avgResponseMs)
    .map((student, index) => ({ ...student, rank: index + 1 }));
}

function buildSummaryRows(room) {
  return buildRanking(room).map((student) => ({
    rank: student.rank,
    studentName: student.name,
    totalScore: student.totalScore,
    correctCount: student.correctCount,
    totalQuestions: room.quiz.questions.length,
    accuracy: `${Math.round((student.correctCount / room.quiz.questions.length) * 100)}%`,
    avgResponseMs: student.avgResponseMs
  }));
}

function buildResponseRows(room) {
  const rows = [];
  for (const student of room.students.values()) {
    room.quiz.questions.forEach((question, questionIndex) => {
      const answer = student.answers.get(questionIndex);
      rows.push({
        studentName: student.name,
        questionIndex,
        prompt: question.prompt,
        options: question.options,
        selectedIndex: answer?.selectedIndex ?? "",
        selectedText: answer ? question.options[answer.selectedIndex] : "",
        correctIndex: question.answerIndex,
        correctText: question.options[question.answerIndex],
        isCorrect: answer?.isCorrect ?? false,
        responseMs: answer?.responseMs ?? "",
        score: answer?.score ?? 0
      });
    });
  }
  return rows;
}

function getAuthorizedRoom(roomCode, hostToken) {
  const room = getRoom(roomCode);
  if (!room || room.hostToken !== hostToken) return null;
  return room;
}

function getRoom(roomCode) {
  return rooms.get(String(roomCode || "").trim().toUpperCase());
}

function roomChannel(roomCode) {
  return `room:${roomCode}`;
}

function normalizeTeacherMessage(message) {
  return String(message || "").trim().replace(/\r\n/g, "\n").slice(0, 500);
}

function uniqueStudentName(room, baseName, excludeId = null) {
  const existing = new Set([...room.students.values()].filter((s) => s.id !== excludeId).map((student) => student.name));
  if (!existing.has(baseName)) return baseName;
  let index = 2;
  let candidate;
  do {
    const suffix = ` (${index})`;
    candidate = `${truncateStudentName(baseName, STUDENT_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
    index += 1;
  } while (existing.has(candidate));
  return candidate;
}

function getQuestionLimitMs(room, index) {
  const question = room.quiz.questions[index];
  return (question.timeLimitSec || room.quiz.defaultTimeLimitSec) * 1000;
}

function average(values) {
  if (values.length === 0) return 0;
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function getLanUrls(serverPort) {
  const urls = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) {
        urls.push(`http://${entry.address}:${serverPort}`);
      }
    }
  }
  return urls;
}

function cleanupRooms() {
  const now = Date.now();
  for (const room of rooms.values()) {
    const finishedExpired = room.status === "finished"
      && room.finishedAt
      && now - room.finishedAt > finishedRoomRetentionMs;
    const waitingExpired = room.status === "waiting"
      && now - room.createdAt > waitingRoomRetentionMs;

    if (finishedExpired || waitingExpired) {
      clearRoomTimer(room);
      rooms.delete(room.code);
    }
  }
}

async function cleanupHistory() {
  try {
    await deleteExpiredSessions(historyRetentionDays);
  } catch (error) {
    console.error(`[supabase] delete expired sessions failed: ${error.message}`);
  }
}
