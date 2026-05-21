// 대추밭 예약 알리미 - background service worker (MV3)
// 1분 주기로 네이버 플레이스 페이지를 확인하고
// 예약 버튼이 열리면 디스코드 webhook + 로컬 알림을 보냅니다.

const ALARM_NAME = "check-reservation";

console.log(
  "[대추밭] service worker booted at",
  new Date().toISOString()
);

const DEFAULT_SETTINGS = {
  enabled: false,
  // 네이버 지도(또는 pcmap.place) URL — 예약 버튼이 떴는지 확인
  monitorUrl:
    "https://map.naver.com/p/search/%EB%8C%80%EC%B6%94%EB%B0%AD%EB%B0%B1%ED%95%9C%EC%9D%98%EC%9B%90%20%EC%98%88%EC%95%BD/place/13258169",
  webhookUrl: "",
  // Discord 사용자 ID — 채워두면 웹훅 메시지에 <@id> 멘션이 들어가서 모바일 푸시 알림이 옴
  mentionUserId: "1479084879621783572",
  // 알림 보내기 ON/OFF — 끄면 모니터링은 계속하면서 알림만 음소거
  notificationsEnabled: true,
  intervalMinutes: 1,
  // 매 체크 사이 ±jitterSeconds 초 랜덤 흔들기 (패턴 탐지 회피)
  jitterSeconds: 5,
  // 0~100, 매 체크마다 이 확률(%)로 그냥 건너뜀 (0이면 항상 체크)
  skipPercent: 0,
  // 기본은 24시간 / 매일 동작. 좁히고 싶으면 팝업에서 조정.
  startHour: 0,
  endHour: 24,
  customWeekdays: [0, 1, 2, 3, 4, 5, 6],
};

// ─────────────────────────────────────────────────────────────
// 초기화
// ─────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get("settings");
  const settings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  await chrome.storage.local.set({ settings });
  await scheduleAlarm(settings);
  console.log("[대추밭] installed");
});

chrome.runtime.onStartup.addListener(async () => {
  const settings = await getSettings();
  await scheduleAlarm(settings);
});

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function scheduleAlarm(settings) {
  // 호환을 위해 이름은 유지하지만 내부적으로 one-shot + 지터로 동작
  await scheduleNextCheck(settings, { initial: true });
}

// one-shot 알람으로 다음 체크를 baseInterval ± jitter 만큼의 랜덤 지연 후에 잡음.
// 매 체크 후 다시 호출돼서 새 알람을 잡는다. 이렇게 하면 60.000초 같은 기계적 패턴이 사라짐.
async function scheduleNextCheck(settings, opts) {
  await chrome.alarms.clear(ALARM_NAME);
  if (!settings.enabled) {
    console.log("[대추밭] alarm cleared (disabled)");
    try { await closeMonitorWindow(); } catch (_) {}
    return;
  }
  const baseMin = Math.max(1, Number(settings.intervalMinutes) || 1);
  const jitterSec = Math.max(0, Math.min(300, Number(settings.jitterSeconds) || 0));
  // 균등분포: -jitterSec ~ +jitterSec
  const offsetSec = (Math.random() * 2 - 1) * jitterSec;
  // 첫 알람(시작 직후)은 살짝 빠르게(6초) — 지연감 줄임
  const delayMin = opts && opts.initial
    ? Math.max(0.1, 0.1 + Math.random() * 0.1) // 6~12초
    : baseMin + offsetSec / 60;
  await chrome.alarms.create(ALARM_NAME, { delayInMinutes: delayMin });
  console.log(
    "[대추밭] next check in",
    (delayMin * 60).toFixed(1),
    "s",
    opts && opts.initial ? "(initial)" : `(base ${baseMin}m + jitter ${offsetSec.toFixed(1)}s)`
  );
}

// ─────────────────────────────────────────────────────────────
// 알람 핸들러
// ─────────────────────────────────────────────────────────────

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  console.log("[대추밭] ⏰ alarm fired at", new Date().toISOString());
  try {
    await runCheck({ manual: false });
  } catch (e) {
    const err = String(e && e.message || e);
    console.error("[대추밭] runCheck error:", err);
    await updateLiveStatus({ lastError: "체크 실패: " + err, lastErrorAt: new Date().toISOString() });
  }
  // 매 체크 후 다음 알람을 새 지터값으로 재예약 — 패턴 회피
  try {
    const settings = await getSettings();
    if (settings.enabled) await scheduleNextCheck(settings);
  } catch (e) {
    const err = String(e && e.message || e);
    console.error("[대추밭] scheduleNextCheck error:", err);
    await updateLiveStatus({ lastError: "재예약 실패: " + err, lastErrorAt: new Date().toISOString() });
  }
});

// 팝업에서 오는 메시지 처리
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "RUN_CHECK") {
        const result = await runCheck({ manual: true });
        // manual 체크 이후에도 다음 알람을 새 지터값으로 재예약
        try {
          const settings = await getSettings();
          if (settings.enabled) await scheduleNextCheck(settings);
        } catch (_) {}
        sendResponse(result);
      } else if (msg.type === "TEST_WEBHOOK") {
        const settings = await getSettings();
        await sendDiscord(settings, {
          title: "🧪 테스트 알림",
          description:
            "대추밭 예약 알리미 — webhook 정상 동작 확인.\n" +
            "이 메시지로 모바일 푸시 알림이 오는지 확인하세요.",
          color: 0x4287f5,
        });
        sendResponse({ ok: true });
      } else if (msg.type === "RESCHEDULE") {
        const settings = await getSettings();
        await scheduleAlarm(settings);
        sendResponse({ ok: true });
      } else if (msg.type === "RESET_BASELINE") {
        await chrome.storage.local.remove("lastState");
        sendResponse({ ok: true });
      } else if (msg.type === "GET_STATUS") {
        const [{ liveStatus = {} }, { lastState }, settings, alarm] = await Promise.all([
          chrome.storage.local.get("liveStatus"),
          chrome.storage.local.get("lastState"),
          getSettings(),
          chrome.alarms.get(ALARM_NAME),
        ]);
        sendResponse({
          ok: true,
          enabled: !!settings.enabled,
          notificationsEnabled: settings.notificationsEnabled !== false,
          liveStatus,
          lastState,
          nextAlarmAt: alarm ? alarm.scheduledTime : null,
          serverNow: Date.now(),
        });
      } else if (msg.type === "RESET_COUNTERS") {
        await resetLiveStatus();
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "unknown message type" });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e && e.message || e) });
    }
  })();
  return true; // async
});

// ─────────────────────────────────────────────────────────────
// 핵심 체크 루틴
// ─────────────────────────────────────────────────────────────

async function runCheck({ manual }) {
  const settings = await getSettings();
  const now = new Date();

  // 모든 시도(스킵 포함)를 카운트 + 마지막 시도 시각 기록
  await incrementCounters({ attempt: true, at: now.toISOString(), manual });

  if (!manual) {
    if (!settings.enabled) {
      return { skipped: true, reason: "disabled" };
    }
    if (!isWithinSchedule(now, settings)) {
      await persistResult({
        ok: true,
        skipped: true,
        reason: "outside-hours",
        at: now.toISOString(),
      });
      await updateLiveStatus({ lastSkipReason: "outside-hours", lastSkipAt: now.toISOString() });
      return { skipped: true, reason: "outside-hours" };
    }
    // 확률적 스킵 — 안티 봇 패턴 회피용
    const skipPct = Math.max(0, Math.min(100, Number(settings.skipPercent) || 0));
    if (skipPct > 0 && Math.random() * 100 < skipPct) {
      await persistResult({
        ok: true,
        skipped: true,
        reason: `random-skip (${skipPct}%)`,
        at: now.toISOString(),
      });
      await updateLiveStatus({ lastSkipReason: "random-skip", lastSkipAt: now.toISOString() });
      return { skipped: true, reason: "random-skip" };
    }
  }

  let detection;
  try {
    detection = await checkReservation(settings.monitorUrl);
    await updateLiveStatus({ lastError: null, lastCheckOkAt: now.toISOString() });
  } catch (e) {
    const err = String(e && e.message || e);
    await persistResult({ ok: false, error: err, at: now.toISOString() });
    await updateLiveStatus({ lastError: err, lastErrorAt: now.toISOString() });
    return { ok: false, error: err };
  }

  const { lastState } = await chrome.storage.local.get("lastState");
  const becameAvailable =
    detection.hasBooking && (!lastState || !lastState.hasBooking);
  const urlChanged =
    detection.hasBooking &&
    lastState &&
    lastState.hasBooking &&
    detection.bookingUrl &&
    detection.bookingUrl !== lastState.bookingUrl;
  const changed = becameAvailable || urlChanged;

  await chrome.storage.local.set({
    lastState: { ...detection, at: now.toISOString() },
  });
  await persistResult({
    ok: true,
    ...detection,
    changed,
    manual,
    at: now.toISOString(),
  });

  // 알림 정책: 예약 버튼이 있으면 매 체크마다 알림 전송.
  // 단, settings.notificationsEnabled === false 면 음소거.
  // (manual=지금 체크 도 같은 정책 적용)
  if (detection.hasBooking && settings.notificationsEnabled !== false) {
    console.log(
      "[대추밭] 예약 감지 → 알림 전송",
      becameAvailable ? "(최초 발견)" : urlChanged ? "(URL 변경)" : "(반복)"
    );
    try {
      await notifyAll(settings, detection, { becameAvailable, urlChanged });
      await incrementCounters({ notify: true, at: now.toISOString() });
    } catch (e) {
      const err = String(e && e.message || e);
      console.error("[대추밭] notifyAll error:", err);
      await updateLiveStatus({ lastError: "알림 실패: " + err, lastErrorAt: now.toISOString() });
    }
  } else if (detection.hasBooking) {
    console.log("[대추밭] 예약 감지 but 알림 OFF — 음소거");
  }

  return { ok: true, ...detection, changed };
}

// ─────────────────────────────────────────────────────────────
// 실시간 상태 추적
// ─────────────────────────────────────────────────────────────

async function incrementCounters({ attempt, notify, at, manual }) {
  const { liveStatus = {} } = await chrome.storage.local.get("liveStatus");
  const updates = { ...liveStatus };
  if (attempt) {
    updates.checkCount = (updates.checkCount || 0) + 1;
    updates.lastCheckAt = at;
    updates.lastCheckManual = !!manual;
  }
  if (notify) {
    updates.notifyCount = (updates.notifyCount || 0) + 1;
    updates.lastNotifiedAt = at;
  }
  await chrome.storage.local.set({ liveStatus: updates });
}

async function updateLiveStatus(patch) {
  const { liveStatus = {} } = await chrome.storage.local.get("liveStatus");
  await chrome.storage.local.set({ liveStatus: { ...liveStatus, ...patch } });
}

async function resetLiveStatus() {
  await chrome.storage.local.set({ liveStatus: {} });
}

function isWithinSchedule(date, settings) {
  const day = date.getDay();
  const allowedDays = Array.isArray(settings.customWeekdays) && settings.customWeekdays.length
    ? settings.customWeekdays
    : [1, 2, 3, 4, 5];
  if (!allowedDays.includes(day)) return false;
  const hour = date.getHours();
  const startHour = Number(settings.startHour);
  const endHour = Number(settings.endHour);
  return hour >= startHour && hour < endHour;
}

// ─────────────────────────────────────────────────────────────
// 네이버 플레이스 fetch & 예약 감지
// ─────────────────────────────────────────────────────────────

// 네이버 플레이스 카테고리 — pcmap.place.naver.com 의 URL 형식에 쓰이는 것들
const PLACE_CATEGORIES = [
  "place", "restaurant", "hospital", "cafe", "accommodation",
  "beautysalon", "hairshop", "attraction", "nailshop", "cosmetics",
  "petshop", "massage", "dental",
];

async function checkReservation(monitorUrl) {
  // 1) map.naver.com / pcmap.place.naver.com 의 카테고리/{id}  ← 예약 버튼 등장 여부 확인
  // 2) m.booking.naver.com/booking/13/bizes/{id}              ← 예약 페이지에서 슬롯 상태 확인
  const categoryRe = new RegExp(
    "\\/(" + PLACE_CATEGORIES.join("|") + ")\\/(\\d+)"
  );
  const placeMatch = monitorUrl.match(categoryRe);
  const bizesMatch = monitorUrl.match(/bizes\/(\d+)/);

  if (placeMatch) {
    const category = placeMatch[1];
    const id = placeMatch[2];
    return await checkPlacePage(monitorUrl, id, category);
  }
  if (bizesMatch) {
    return await checkBookingPage(monitorUrl, bizesMatch[1]);
  }
  throw new Error(
    "URL에서 place ID(/place|restaurant|hospital|...) 또는 bizes ID를 찾을 수 없습니다."
  );
}

// 1) 정확 모드 — m.booking 페이지는 클라이언트 렌더링이라 HTML fetch만으론 DOM이 안 보임.
//
// 전략: 최소화된 작은 팝업 창을 한 번만 띄워서 계속 살려둔다.
// 매 체크 시:
//   1) 그 창의 탭을 chrome.tabs.reload로 새로고침
//   2) "complete" 상태가 되면 chrome.scripting.executeScript 로 DOM에서 정보 추출
// 창이 사용자에 의해 닫혔거나 사라졌으면 다시 만든다.
// 사용자가 자동 체크를 끄면 창도 같이 닫는다.

const MONITOR_WINDOW_KEY = "monitorWindow";
let _checkInFlight = false;

async function getMonitorWindowRef() {
  try {
    const stored = await chrome.storage.session.get(MONITOR_WINDOW_KEY);
    return stored[MONITOR_WINDOW_KEY] || null;
  } catch (_) {
    return null;
  }
}

async function setMonitorWindowRef(ref) {
  try {
    if (ref === null) {
      await chrome.storage.session.remove(MONITOR_WINDOW_KEY);
    } else {
      await chrome.storage.session.set({ [MONITOR_WINDOW_KEY]: ref });
    }
  } catch (_) {}
}

async function closeMonitorWindow() {
  const ref = await getMonitorWindowRef();
  if (ref && ref.windowId) {
    try { await chrome.windows.remove(ref.windowId); } catch (_) {}
  }
  await setMonitorWindowRef(null);
}

async function checkBookingPage(monitorUrl, bizId) {
  if (_checkInFlight) {
    return {
      mode: "booking-page",
      bizId,
      sourceUrl: monitorUrl,
      monitorUrl,
      hasBooking: false,
      bookingUrl: null,
      buttonTexts: [],
      serviceTitles: [],
      reason: "이전 체크가 아직 진행 중이라 건너뜀",
      fetchedAt: new Date().toISOString(),
    };
  }
  _checkInFlight = true;

  try {
    const tabId = await ensureMonitorTab(monitorUrl);

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractBookingFromDom,
    });
    const info = (results && results[0] && results[0].result) || {};

    return {
      mode: "booking-page",
      bizId,
      sourceUrl: monitorUrl,
      monitorUrl,
      hasBooking: !!info.hasBooking,
      bookingUrl: info.hasBooking ? monitorUrl : null,
      buttonTexts: info.buttonTexts || [],
      serviceTitles: info.serviceTitles || [],
      reason: info.reason,
      fetchedAt: new Date().toISOString(),
    };
  } finally {
    _checkInFlight = false;
  }
}

// 모니터링 탭을 보장: 있으면 reload, 없으면 새로 만들고 로드 완료까지 기다림.
// 주의: 네이버는 /place/{id} → /restaurant/{id} 같은 redirect를 자주 함.
// 따라서 tab.url을 monitorUrl과 직접 비교하면 매번 다르게 보여서 불필요한 navigate가 발생함.
// 대신 ref에 "마지막에 우리가 navigate 요청한 URL"을 저장해두고 그걸 기준으로 비교.
async function ensureMonitorTab(monitorUrl) {
  const ref = await getMonitorWindowRef();
  if (ref && ref.windowId && ref.tabId) {
    try {
      await chrome.windows.get(ref.windowId);
      await chrome.tabs.get(ref.tabId);
      // 요청한 URL이 직전과 같으면 → 그냥 reload (창 재사용)
      // 다르면 → navigate (사용자가 모니터링 URL 바꿨을 때만)
      if (ref.requestedUrl === monitorUrl) {
        console.log("[대추밭] ♻️ 기존 창 reload");
        await navigateAndWait(ref.tabId, () => chrome.tabs.reload(ref.tabId));
      } else {
        console.log("[대추밭] 🔄 기존 창에서 URL 변경");
        await navigateAndWait(ref.tabId, () =>
          chrome.tabs.update(ref.tabId, { url: monitorUrl })
        );
        await setMonitorWindowRef({ ...ref, requestedUrl: monitorUrl });
      }
      return ref.tabId;
    } catch (_) {
      // 창/탭이 사라짐 — ref 정리 후 새로 만듦
      console.log("[대추밭] 기존 창이 사라짐 → 재생성");
      await setMonitorWindowRef(null);
    }
  }

  // 새 최소화 팝업 창 생성 (처음 또는 외부에서 닫혔을 때만)
  console.log("[대추밭] 🆕 새 모니터 창 생성");
  // 주의: state:"minimized" 는 width/height/left/top 과 동시 사용 불가
  let win;
  try {
    win = await chrome.windows.create({
      url: monitorUrl,
      type: "popup",
      focused: false,
      state: "minimized",
    });
  } catch (e) {
    // 일부 환경에서 minimized 거부 시 fallback: 작은 unfocused 창
    try {
      win = await chrome.windows.create({
        url: monitorUrl,
        type: "popup",
        focused: false,
        width: 400,
        height: 200,
        left: 0,
        top: 0,
      });
    } catch (e2) {
      throw new Error("팝업 창 생성 실패: " + (e2 && e2.message || e2));
    }
  }
  const tabId = win && win.tabs && win.tabs[0] && win.tabs[0].id;
  if (!tabId) {
    try { if (win && win.id) await chrome.windows.remove(win.id); } catch (_) {}
    throw new Error("팝업 창에서 탭 ID를 찾지 못함");
  }
  await setMonitorWindowRef({
    windowId: win.id,
    tabId,
    requestedUrl: monitorUrl,
  });
  // 초기 로드 완료 대기
  await waitForComplete(tabId, 15000);
  return tabId;
}

// 모니터 창이 외부 요인(사용자가 직접 닫기, Chrome 정리 등)으로 사라지면 ref도 정리
chrome.windows.onRemoved.addListener(async (windowId) => {
  const ref = await getMonitorWindowRef();
  if (ref && ref.windowId === windowId) {
    console.log("[대추밭] 모니터 창이 닫힘 → ref 정리");
    await setMonitorWindowRef(null);
  }
});

function stripFragment(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.toString();
  } catch (_) {
    return url;
  }
}

// 탭 이동/리로드를 시작하고 "complete" 이벤트 또는 타임아웃까지 기다림.
function navigateAndWait(tabId, action) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { chrome.tabs.onUpdated.removeListener(listener); } catch (_) {}
      resolve();
    };
    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") finish();
    }
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(finish, 15000);
    Promise.resolve()
      .then(() => action())
      .catch(() => finish());
  });
}

function waitForComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { chrome.tabs.onUpdated.removeListener(listener); } catch (_) {}
      resolve();
    };
    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") finish();
    }
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(finish, timeoutMs);
  });
}

// 이 함수는 네이버 페이지 컨텍스트에서 실행됨.
// HomeBookingList__btn_book 요소가 나타날 때까지 짧게 폴링한 뒤 텍스트를 수집.
async function extractBookingFromDom() {
  const deadline = Date.now() + 8000; // 최대 8초 대기
  let buttons = [];
  while (Date.now() < deadline) {
    buttons = document.querySelectorAll('[class*="HomeBookingList__btn_book"]');
    if (buttons.length > 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (buttons.length === 0) {
    return {
      hasBooking: false,
      buttonTexts: [],
      serviceTitles: [],
      reason: "HomeBookingList__btn_book 요소가 8초 내에 렌더링되지 않음",
    };
  }
  const buttonTexts = Array.from(buttons)
    .map((b) => (b.textContent || "").trim())
    .filter(Boolean);
  const titles = document.querySelectorAll(
    '[class*="HomeBookingList__desc_title"]'
  );
  const serviceTitles = Array.from(titles)
    .map((t) => (t.textContent || "").trim())
    .filter(Boolean);
  return {
    hasBooking: buttonTexts.includes("예약하기"),
    buttonTexts,
    serviceTitles,
  };
}

// 2) 정확 모드 — place 페이지에서 "예약" 버튼이 떴는지 검사
// pcmap.place.naver.com/{category}/{id}/home 을 영구 최소화 창에 렌더하고 DOM에서 anchor 추출.
async function checkPlacePage(monitorUrl, placeId, category) {
  if (_checkInFlight) {
    return {
      mode: "place-page",
      placeId,
      category,
      sourceUrl: monitorUrl,
      monitorUrl,
      hasBooking: false,
      bookingUrl: null,
      reason: "이전 체크가 아직 진행 중이라 건너뜀",
      fetchedAt: new Date().toISOString(),
    };
  }
  _checkInFlight = true;
  try {
    // map.naver.com SPA 대신 pcmap.place.naver.com 으로 정규화 (DOM이 깔끔)
    // /place/ 카테고리는 Naver가 적절한 카테고리로 자동 redirect 함.
    const cat = category || "place";
    const renderUrl = `https://pcmap.place.naver.com/${cat}/${placeId}/home`;
    const tabId = await ensureMonitorTab(renderUrl);

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractPlaceBookingFromDom,
    });
    const info = (results && results[0] && results[0].result) || {};

    // 상대 URL을 절대 URL로 변환 (디스코드에서 클릭 가능하게)
    let absBookingUrl = info.bookingUrl || null;
    if (absBookingUrl && absBookingUrl.startsWith("/")) {
      absBookingUrl = "https://pcmap.place.naver.com" + absBookingUrl;
    }

    return {
      mode: "place-page",
      placeId,
      category: cat,
      sourceUrl: renderUrl,
      monitorUrl,
      hasBooking: !!info.hasBooking,
      bookingUrl: absBookingUrl,
      linkText: info.linkText,
      reason: info.reason,
      fetchedAt: new Date().toISOString(),
    };
  } finally {
    _checkInFlight = false;
  }
}

// 페이지 컨텍스트에서 실행됨.
// 예약 버튼 패턴: role="button" 인 anchor + 짧은 "예약" 텍스트.
// href는 카테고리에 따라 절대(m.booking.naver.com/...) 또는 상대(/restaurant/.../booking?...) 형식 모두 가능.
async function extractPlaceBookingFromDom() {
  const deadline = Date.now() + 10000; // 최대 10초 폴링

  function findIn(root) {
    // 1차: role="button" 인 anchor (네이버 예약 버튼은 항상 이 패턴)
    const buttonAnchors = root.querySelectorAll('a[role="button"]');
    for (const a of buttonAnchors) {
      const text = (a.textContent || "").trim();
      if (text && text.length <= 12 && /예약/.test(text)) {
        return {
          hasBooking: true,
          bookingUrl: a.href || a.getAttribute("href") || "",
          linkText: text,
        };
      }
    }
    // 2차 fallback: 텍스트가 정확히 "예약" 패턴인 모든 anchor
    const allAnchors = root.querySelectorAll("a");
    for (const a of allAnchors) {
      const text = (a.textContent || "").trim();
      if (/^(예약|예약하기|바로 예약|예약 신청)$/.test(text)) {
        return {
          hasBooking: true,
          bookingUrl: a.href || a.getAttribute("href") || "",
          linkText: text,
        };
      }
    }
    return null;
  }

  while (Date.now() < deadline) {
    const found = findIn(document);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 300));
  }
  return {
    hasBooking: false,
    reason:
      "예약 anchor (role=button + '예약' 짧은 텍스트)가 10초 내에 나타나지 않음",
  };
}

async function persistResult(result) {
  const { history = [] } = await chrome.storage.local.get("history");
  history.unshift(result);
  await chrome.storage.local.set({ history: history.slice(0, 50) });
}

// ─────────────────────────────────────────────────────────────
// 알림 전송
// ─────────────────────────────────────────────────────────────

async function notifyAll(settings, detection, flags) {
  let titlePrefix = "🔔";
  let titleMain = "예약 가능";
  if (flags.becameAvailable) {
    titlePrefix = "🌿";
    titleMain = "예약 버튼이 떴습니다!";
  } else if (flags.urlChanged) {
    titlePrefix = "🔁";
    titleMain = "예약 페이지가 갱신되었습니다";
  } else {
    titlePrefix = "🔔";
    titleMain = "예약 계속 열려있음";
  }

  const lines = [];
  if (detection.bookingUrl) {
    lines.push(`**바로 예약하러 가기**\n${detection.bookingUrl}`);
  }
  if (detection.serviceTitles && detection.serviceTitles.length) {
    lines.push(
      `**감지된 서비스**\n${detection.serviceTitles.map((s) => `• ${s}`).join("\n")}`
    );
  }
  if (detection.buttonTexts && detection.buttonTexts.length) {
    lines.push(
      `**버튼 상태**\n${detection.buttonTexts.map((s) => `• ${s}`).join("\n")}`
    );
  }

  await Promise.allSettled([
    sendDiscord(settings, {
      title: `${titlePrefix} 대추밭 — ${titleMain}`,
      description: lines.join("\n\n") || detection.monitorUrl,
      color: flags.urlChanged ? 0xf5a623 : 0x00aa55,
    }),
    showLocalNotification(detection, titleMain),
  ]);
}

async function sendDiscord(settings, embed) {
  const webhookUrl = settings && settings.webhookUrl;
  if (!webhookUrl) {
    throw new Error("디스코드 webhook URL이 설정되지 않았습니다.");
  }
  const mentionId = (settings.mentionUserId || "").trim();

  // 멘션(< @id >)은 반드시 content 필드에 있어야 푸시 알림이 트리거됨.
  // embed 안에 넣으면 그냥 텍스트로만 표시되고 알림은 안 옴.
  const body = {
    username: "대추밭 예약 알리미",
    content: mentionId ? `<@${mentionId}>` : undefined,
    embeds: [{ ...embed, timestamp: new Date().toISOString() }],
    // allowed_mentions 를 명시해야 디스코드가 진짜로 그 유저를 ping 함
    allowed_mentions: mentionId
      ? { users: [mentionId] }
      : { parse: [] },
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok && res.status !== 204) {
    const text = await res.text().catch(() => "");
    throw new Error(`디스코드 전송 실패: HTTP ${res.status} ${text}`);
  }
}

async function showLocalNotification(detection, title) {
  try {
    await chrome.notifications.create({
      type: "basic",
      iconUrl: "icon128.png",
      title,
      message: detection.bookingUrl || detection.monitorUrl,
      priority: 2,
    });
  } catch (e) {
    console.log("[대추밭] notification failed:", e);
  }
}
