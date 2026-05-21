// 대추밭 예약 알리미 - popup UI logic

const DAYS = ["일", "월", "화", "수", "목", "금", "토"];

const els = {
  monitorUrl: document.getElementById("monitorUrl"),
  webhookUrl: document.getElementById("webhookUrl"),
  mentionUserId: document.getElementById("mentionUserId"),
  notificationsEnabled: document.getElementById("notificationsEnabled"),
  startHour: document.getElementById("startHour"),
  endHour: document.getElementById("endHour"),
  intervalMinutes: document.getElementById("intervalMinutes"),
  jitterSeconds: document.getElementById("jitterSeconds"),
  skipPercent: document.getElementById("skipPercent"),
  daysContainer: document.getElementById("daysContainer"),
  startBtn: document.getElementById("startBtn"),
  stopBtn: document.getElementById("stopBtn"),
  saveBtn: document.getElementById("saveBtn"),
  testBtn: document.getElementById("testBtn"),
  checkNowBtn: document.getElementById("checkNowBtn"),
  resetBtn: document.getElementById("resetBtn"),
  status: document.getElementById("status"),
  runState: document.getElementById("runState"),
  liveBox: document.getElementById("liveBox"),
  pulse: document.getElementById("pulse"),
  liveRun: document.getElementById("liveRun"),
  liveLastCheck: document.getElementById("liveLastCheck"),
  liveNextCheck: document.getElementById("liveNextCheck"),
  liveCount: document.getElementById("liveCount"),
  liveLastNotify: document.getElementById("liveLastNotify"),
  liveBooking: document.getElementById("liveBooking"),
  liveError: document.getElementById("liveError"),
};

let _currentEnabled = false;

const DEFAULT_SETTINGS = {
  enabled: false,
  monitorUrl:
    "https://map.naver.com/p/search/%EB%8C%80%EC%B6%94%EB%B0%AD%EB%B0%B1%ED%95%9C%EC%9D%98%EC%9B%90%20%EC%98%88%EC%95%BD/place/13258169",
  webhookUrl: "",
  mentionUserId: "1479084879621783572",
  notificationsEnabled: true,
  intervalMinutes: 1,
  jitterSeconds: 5,
  skipPercent: 0,
  startHour: 0,
  endHour: 24,
  customWeekdays: [0, 1, 2, 3, 4, 5, 6],
};

function renderDays(selected) {
  els.daysContainer.innerHTML = "";
  DAYS.forEach((label, idx) => {
    const id = `day-${idx}`;
    const wrap = document.createElement("label");
    wrap.htmlFor = id;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.id = id;
    cb.value = String(idx);
    cb.checked = selected.includes(idx);
    wrap.appendChild(cb);
    wrap.appendChild(document.createTextNode(label));
    els.daysContainer.appendChild(wrap);
  });
}

function readSettingsFromUI() {
  const days = Array.from(
    els.daysContainer.querySelectorAll("input[type=checkbox]:checked")
  ).map((el) => Number(el.value));
  return {
    // enabled 는 시작/정지 버튼이 따로 조작하므로 UI에서 안 읽고 별도로 set
    monitorUrl: els.monitorUrl.value.trim(),
    webhookUrl: els.webhookUrl.value.trim(),
    mentionUserId: els.mentionUserId.value.trim().replace(/[^0-9]/g, ""),
    notificationsEnabled: els.notificationsEnabled.checked,
    intervalMinutes: Math.max(1, Number(els.intervalMinutes.value) || 1),
    jitterSeconds: Math.max(0, Math.min(300, Number(els.jitterSeconds.value) || 0)),
    skipPercent: Math.max(0, Math.min(100, Number(els.skipPercent.value) || 0)),
    startHour: Math.max(0, Math.min(23, Number(els.startHour.value) || 0)),
    endHour: Math.max(1, Math.min(24, Number(els.endHour.value) || 24)),
    customWeekdays: days.length ? days : [1, 2, 3, 4, 5],
  };
}

function fillUI(settings) {
  els.monitorUrl.value = settings.monitorUrl || "";
  els.webhookUrl.value = settings.webhookUrl || "";
  els.mentionUserId.value = settings.mentionUserId || "";
  els.notificationsEnabled.checked = settings.notificationsEnabled !== false;
  els.startHour.value = settings.startHour ?? 9;
  els.endHour.value = settings.endHour ?? 18;
  els.intervalMinutes.value = settings.intervalMinutes ?? 1;
  els.jitterSeconds.value = settings.jitterSeconds ?? 5;
  els.skipPercent.value = settings.skipPercent ?? 0;
  renderDays(
    Array.isArray(settings.customWeekdays) && settings.customWeekdays.length
      ? settings.customWeekdays
      : [1, 2, 3, 4, 5]
  );
  applyRunState(!!settings.enabled);
}

function applyRunState(enabled) {
  _currentEnabled = enabled;
  if (enabled) {
    els.runState.textContent = "실행 중";
    els.runState.className = "run-state running";
    els.startBtn.disabled = true;
    els.stopBtn.disabled = false;
  } else {
    els.runState.textContent = "중지됨";
    els.runState.className = "run-state stopped";
    els.startBtn.disabled = false;
    els.stopBtn.disabled = true;
  }
}

async function loadSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  fillUI({ ...DEFAULT_SETTINGS, ...(settings || {}) });
  await refreshStatus();
  startLiveTimer();
}

async function persistSettings(extra) {
  const base = await chrome.storage.local.get("settings");
  const merged = {
    ...DEFAULT_SETTINGS,
    ...(base.settings || {}),
    ...readSettingsFromUI(),
    ...(extra || {}),
  };
  await chrome.storage.local.set({ settings: merged });
  await chrome.runtime.sendMessage({ type: "RESCHEDULE" });
  return merged;
}

async function saveSettings() {
  const settings = await persistSettings();
  applyRunState(!!settings.enabled);
  setStatus(
    `<span class="ok">저장됨</span> · ${settings.enabled ? "실행 중" : "중지됨"} · 주기 ${settings.intervalMinutes}분 · ${settings.startHour}–${settings.endHour}시`
  );
}

async function startMonitoring() {
  els.startBtn.disabled = true;
  setStatus("시작 중…");
  try {
    const settings = await persistSettings({ enabled: true });
    applyRunState(true);
    // 시작 직후 한 번 즉시 체크
    const res = await chrome.runtime.sendMessage({ type: "RUN_CHECK" });
    if (res && res.ok === false) {
      setStatus(`<span class="err">시작은 됐지만 첫 체크 실패:</span> ${res.error}`);
    } else {
      setStatus(
        `<span class="ok">시작됨</span> · 주기 ${settings.intervalMinutes}분 · 첫 체크 완료`
      );
      await refreshStatus();
    }
  } catch (e) {
    setStatus(`<span class="err">시작 실패:</span> ${e && e.message || e}`);
    applyRunState(false);
  }
}

async function stopMonitoring() {
  els.stopBtn.disabled = true;
  setStatus("정지 중…");
  try {
    await persistSettings({ enabled: false });
    applyRunState(false);
    setStatus(`<span class="warn">중지됨</span> · 모니터 창도 닫혔습니다.`);
  } catch (e) {
    setStatus(`<span class="err">정지 실패:</span> ${e && e.message || e}`);
  }
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("ko-KR", { hour12: false });
}

function fmtRelativePast(iso, nowMs) {
  if (!iso) return "—";
  const t = new Date(iso).getTime();
  const sec = Math.max(0, Math.round((nowMs - t) / 1000));
  if (sec < 60) return `${sec}초 전`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}분 ${sec % 60}초 전`;
  const hr = Math.floor(min / 60);
  return `${hr}시간 ${min % 60}분 전`;
}

function fmtRelativeFuture(targetMs, nowMs) {
  if (!targetMs) return "—";
  const sec = Math.round((targetMs - nowMs) / 1000);
  if (sec <= 0) return "곧 (지연)";
  if (sec < 60) return `${sec}초 후`;
  const min = Math.floor(sec / 60);
  return `${min}분 ${sec % 60}초 후`;
}

let _liveTimer = null;

async function refreshLive() {
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: "GET_STATUS" });
  } catch (e) {
    return;
  }
  if (!res || !res.ok) return;

  const now = Date.now();
  const live = res.liveStatus || {};
  const ls = res.lastState;
  const enabled = res.enabled;

  // 펄스 + 상태 표시
  els.liveBox.classList.toggle("stopped", !enabled);
  els.pulse.classList.toggle("stopped", !enabled);
  els.liveRun.textContent = enabled
    ? (res.notificationsEnabled ? "실행 중 🔔" : "실행 중 🔕")
    : "중지됨";
  els.liveRun.className = "v " + (enabled ? "ok" : "err");

  // 마지막 체크
  els.liveLastCheck.textContent = live.lastCheckAt
    ? fmtRelativePast(live.lastCheckAt, now)
    : "—";

  // 다음 체크
  if (!enabled) {
    els.liveNextCheck.textContent = "—";
    els.liveNextCheck.className = "v";
  } else if (res.nextAlarmAt) {
    els.liveNextCheck.textContent = fmtRelativeFuture(res.nextAlarmAt, now);
    const overdue = res.nextAlarmAt < now - 5000;
    els.liveNextCheck.className = "v " + (overdue ? "err" : "ok");
  } else {
    els.liveNextCheck.textContent = "예약된 알람 없음 ⚠️";
    els.liveNextCheck.className = "v err";
  }

  // 누적 체크
  els.liveCount.textContent = `${live.checkCount || 0}회 (알림 ${live.notifyCount || 0}회)`;

  // 마지막 알림
  els.liveLastNotify.textContent = live.lastNotifiedAt
    ? fmtRelativePast(live.lastNotifiedAt, now)
    : "아직 없음";

  // 현재 예약 상태
  if (ls) {
    if (ls.hasBooking) {
      els.liveBooking.textContent = "✅ 가능 — " + (ls.linkText || "예약");
      els.liveBooking.className = "v ok";
    } else {
      els.liveBooking.textContent = "❌ 없음";
      els.liveBooking.className = "v warn";
    }
  } else {
    els.liveBooking.textContent = "—";
    els.liveBooking.className = "v";
  }

  // 에러 박스
  if (live.lastError) {
    els.liveError.style.display = "block";
    els.liveError.textContent = `⚠️ ${fmtRelativePast(live.lastErrorAt, now)}: ${live.lastError}`;
  } else {
    els.liveError.style.display = "none";
  }
}

function startLiveTimer() {
  stopLiveTimer();
  refreshLive();
  _liveTimer = setInterval(refreshLive, 1000);
}

function stopLiveTimer() {
  if (_liveTimer) {
    clearInterval(_liveTimer);
    _liveTimer = null;
  }
}

window.addEventListener("unload", stopLiveTimer);

async function refreshStatus() {
  const { lastState, history = [] } = await chrome.storage.local.get([
    "lastState",
    "history",
  ]);
  const last = history[0];
  let html = "";
  if (lastState) {
    html += `<div><span class="label">마지막 상태:</span> ${
      lastState.hasBooking
        ? '<span class="ok">예약 가능</span>'
        : '<span class="warn">예약 없음</span>'
    }</div>`;
    if (lastState.bookingUrl) {
      html += `<div><span class="label">예약 URL:</span> <a href="${lastState.bookingUrl}" target="_blank">${lastState.bookingUrl}</a></div>`;
    }
    html += `<div><span class="label">감지 시각:</span> ${fmtTime(lastState.at)}</div>`;
  } else {
    html += `<div class="label">아직 체크 기록이 없습니다.</div>`;
  }
  if (last && last.skipped) {
    html += `<div class="label">최근 시도: 건너뜀 (${last.reason}) — ${fmtTime(last.at)}</div>`;
  } else if (last && last.ok === false) {
    html += `<div><span class="err">오류:</span> ${last.error}</div>`;
  }
  els.status.innerHTML = html;
}

function setStatus(html) {
  els.status.innerHTML = html;
}

async function testWebhook() {
  setStatus("디스코드 테스트 전송 중…");
  const res = await chrome.runtime.sendMessage({ type: "TEST_WEBHOOK" });
  if (res?.ok) setStatus(`<span class="ok">테스트 알림 전송 성공</span>`);
  else setStatus(`<span class="err">테스트 실패:</span> ${res?.error || "알 수 없음"}`);
}

async function checkNow() {
  setStatus("지금 체크 중…");
  const res = await chrome.runtime.sendMessage({ type: "RUN_CHECK" });
  if (!res?.ok) {
    setStatus(`<span class="err">체크 실패:</span> ${res?.error || "알 수 없음"}`);
    return;
  }
  await refreshStatus();
}

async function resetBaseline() {
  await chrome.runtime.sendMessage({ type: "RESET_BASELINE" });
  setStatus(
    `<span class="ok">상태 기록 초기화</span> — 다음 체크부터 새로 기록합니다. (알림은 예약 있으면 매번 옵니다)`
  );
}

els.startBtn.addEventListener("click", startMonitoring);
els.stopBtn.addEventListener("click", stopMonitoring);
els.saveBtn.addEventListener("click", saveSettings);
els.testBtn.addEventListener("click", testWebhook);
els.checkNowBtn.addEventListener("click", checkNow);
els.resetBtn.addEventListener("click", resetBaseline);

// 알림 토글은 즉시 적용 (저장 버튼 따로 안 눌러도 음소거 효과 바로)
els.notificationsEnabled.addEventListener("change", async () => {
  await persistSettings();
  setStatus(
    els.notificationsEnabled.checked
      ? `<span class="ok">🔔 알림 ON</span>`
      : `<span class="warn">🔕 알림 OFF (모니터링은 계속)</span>`
  );
});

loadSettings();
