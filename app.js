/* ============================================================
 * 「测一测 · 你的渣女指数」交互逻辑
 *
 * 上线前请重点确认：
 * 1. APP_CONFIG.demoPayment 改为 false；
 * 2. 接入 createOrder / requestPayment（见文件下方注释）；
 * 3. 支付成功后必须由服务端回调验签，再发放报告权限；
 * 4. 按抖音开放平台要求补充隐私政策、用户协议、购买须知。
 * ============================================================ */

(function () {
  "use strict";

  const DATA = window.ZHANV_DATA;
  if (!DATA) {
    console.error("test-data.js 没有正确加载");
    return;
  }

  // paid = 平台兑换码版；free = 免费静态版；offline = 夸克离线单文件版。
  // 由构建脚本在 HTML 里注入 window.ZHANV_BUILD。
  const BUILD_MODE = window.ZHANV_BUILD || "paid";
  const IS_FREE_BUILD = BUILD_MODE === "free" || BUILD_MODE === "offline";
  const IS_OFFLINE = BUILD_MODE === "offline";

  /* ======================= 可修改配置 ======================= */
  const APP_CONFIG = {
    // 成品默认：平台收银台收款 + 兑换码交付。
    // 没有微信/支付宝商户资质时，不要改成 direct。
    salesMode: IS_FREE_BUILD ? "free" : "redeem", // redeem | direct | free
    buildMode: BUILD_MODE,

    // 演示支付已关闭；真实支付未接入前不要收钱。
    demoPayment: false,

    // 销售渠道：direct（未带渠道）| douyin | xianyu
    // 只用于文案、埋点和订单归属，不再决定是否显示微信/支付宝。
    channel: (function () {
      const value = String(new URLSearchParams(window.location.search).get("channel") || "").toLowerCase();
      return ["douyin", "xianyu"].includes(value) ? value : "direct";
    })(),

    // 改题后建议 +1，避免旧答案和新题号错位。
    storageVersion: 2,
    storageKey: "zhanv_test_state_v2",

    // 地址栏加 ?debug=1 可在控制台看到埋点。
    debug: /[?&]debug=1/.test(window.location.search)
  };

  const PLATFORM_NAMES = { douyin: "抖音", xianyu: "闲鱼" };
  const PENDING_ORDER_KEY = "zhanv_pending_order_v1";

  function isPlatformChannel() {
    return APP_CONFIG.channel === "douyin" || APP_CONFIG.channel === "xianyu";
  }

  function isFreeBuild() {
    return IS_FREE_BUILD;
  }

  function isRedeemOnly() {
    if (IS_FREE_BUILD) return false;
    return APP_CONFIG.salesMode === "redeem" || isPlatformChannel();
  }

  function platformName() {
    return PLATFORM_NAMES[APP_CONFIG.channel] || "平台";
  }

  /* ======================= 基础工具 ======================= */
  const $ = (selector, root) => (root || document).querySelector(selector);
  const $$ = (selector, root) => Array.prototype.slice.call((root || document).querySelectorAll(selector));
  const pad2 = (number) => String(number).padStart(2, "0");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function escapeHTML(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function track(event, payload) {
    const record = Object.assign({ event: event, ts: Date.now() }, payload || {});
    if (!window.__ZHANV_EVENTS) window.__ZHANV_EVENTS = [];
    window.__ZHANV_EVENTS.push(record);
    if (Array.isArray(window.dataLayer)) window.dataLayer.push(record);
    if (APP_CONFIG.debug) console.log("[zhanv]", record);
  }

  /* ======================= 状态 ======================= */
  const state = {
    view: "landing",
    index: 0,
    answers: {},
    completed: false,
    unlocked: false,
    currentResult: null,
    isAdvancing: false,
    paymentBusy: false,
    redeemBusy: false,
    selectedPayMethod: "wechat",
    entitlementSource: null
  };

  let advanceTimer = null;
  let toastTimer = null;
  let analysisTimers = [];
  let posterUrl = "";

  /* ======================= DOM ======================= */
  const views = $$(".view");
  const startBtn = $("#startBtn");
  const startBtnText = $("#startBtnText");
  const resumeNote = $("#resumeNote");
  const qCounter = $("#qCounter");
  const qNumber = $("#qNumber");
  const qText = $("#qText");
  const options = $("#options");
  const segments = $("#segments");
  const prevBtn = $("#prevBtn");
  const analyzeStep = $("#analyzeStep");
  const analyzeBar = $("#analyzeBar");
  const resultHero = $("#resultHero");
  const reportLocked = $("#reportLocked");
  const fullReport = $("#fullReport");
  const stickyPay = $("#stickyPay");
  const sheetBackdrop = $("#sheetBackdrop");
  const paySheet = $("#paySheet");
  const payConfirm = $("#payConfirm");
  const payConfirmText = $("#payConfirmText");
  const payArrow = $("#payArrow");
  const payMethodList = $("#payMethodList");
  const stickyLabel = $("#stickyLabel");
  const stickyCurrency = $("#stickyCurrency");
  const stickyPrice = $("#stickyPrice");
  const unlockBtnText = $("#unlockBtnText");
  const redeemModal = $("#redeemModal");
  const redeemInput = $("#redeemInput");
  const redeemError = $("#redeemError");
  const redeemConfirm = $("#redeemConfirm");
  const redeemDemoNote = $("#redeemDemoNote");
  const redeemIntro = $("#redeemIntro");
  const posterModal = $("#posterModal");
  const posterImage = $("#posterImage");
  const downloadPoster = $("#downloadPoster");
  const toast = $("#toast");

  /* ======================= 存档 ======================= */
  function saveState() {
    try {
      localStorage.setItem(
        APP_CONFIG.storageKey,
        JSON.stringify({
          version: APP_CONFIG.storageVersion,
          answers: state.answers,
          completed: state.completed,
          unlocked: state.unlocked,
          entitlementSource: state.entitlementSource,
          updatedAt: Date.now()
        })
      );
    } catch (error) {
      // 隐私模式下 localStorage 可能不可用，不影响本次使用。
    }
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(APP_CONFIG.storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.version !== APP_CONFIG.storageVersion) return null;

      const answers = {};
      DATA.questions.forEach((question) => {
        const value = Number(parsed.answers && parsed.answers[question.id]);
        if (value >= 1 && value <= 5) answers[question.id] = value;
      });

      const answeredCount = Object.keys(answers).length;
      const completed = Boolean(parsed.completed) && answeredCount === DATA.questions.length;
      const unlocked = completed && Boolean(parsed.unlocked);
      return {
        answers: answers,
        completed: completed,
        unlocked: unlocked,
        entitlementSource: parsed.entitlementSource || (unlocked ? "saved" : null),
        answeredCount: answeredCount
      };
    } catch (error) {
      return null;
    }
  }

  /* ======================= 计分 ======================= */
  function bandFor(score) {
    if (score >= 60) return "high";
    if (score <= 40) return "low";
    return "mid";
  }

  function calcResult() {
    const dims = {};
    let total = 0;

    DATA.dimensionOrder.forEach((key) => {
      const dimQuestions = DATA.questions.filter((question) => question.dim === key);
      let raw = 0;

      dimQuestions.forEach((question) => {
        let value = Number(state.answers[question.id]);
        if (!value) value = 3;
        raw += question.reverse ? 6 - value : value;
      });

      const min = dimQuestions.length;
      const max = dimQuestions.length * 5;
      const score = Math.max(0, Math.min(100, Math.round(((raw - min) / (max - min)) * 100)));
      dims[key] = Object.assign({}, DATA.dimensions[key], {
        score: score,
        band: bandFor(score)
      });
      total += score * Number(DATA.dimensions[key].weight);
    });

    total = Math.max(0, Math.min(100, Math.round(total)));

    let tier = DATA.tiers[DATA.tiers.length - 1];
    for (let i = 0; i < DATA.tiers.length; i += 1) {
      if (total >= DATA.tiers[i].min && total <= DATA.tiers[i].max) {
        tier = DATA.tiers[i];
        break;
      }
    }

    let topKey = DATA.dimensionOrder[0];
    let lowKey = DATA.dimensionOrder[0];
    DATA.dimensionOrder.forEach((key) => {
      if (dims[key].score > dims[topKey].score) topKey = key;
      if (dims[key].score < dims[lowKey].score) lowKey = key;
    });

    return {
      total: total,
      dims: dims,
      tier: tier,
      topKey: topKey,
      lowKey: lowKey,
      persona: DATA.personas[topKey]
    };
  }

  function firstUnansweredIndex() {
    const index = DATA.questions.findIndex((question) => !state.answers[question.id]);
    return index === -1 ? DATA.questions.length - 1 : index;
  }

  /* ======================= 视图切换 ======================= */
  function showView(name) {
    state.view = name;
    views.forEach((view) => {
      const active = view.dataset.view === name;
      view.hidden = !active;
      view.classList.toggle("is-active", active);
    });
    if (name !== "result") stickyPay.hidden = true;
    window.scrollTo(0, 0);
  }

  function updateLandingState() {
    const answeredCount = Object.keys(state.answers).length;

    if (state.completed) {
      let tierName = "";
      try {
        tierName = calcResult().tier.name;
      } catch (error) {
        tierName = "";
      }
      startBtnText.textContent = "查看我的报告";
      resumeNote.hidden = false;
      resumeNote.textContent = tierName
        ? "上次的结果：" + tierName + " · 点击查看完整报告"
        : "上次的报告还在，点击查看";
      return;
    }

    if (answeredCount > 0) {
      startBtnText.textContent = "继续测试";
      resumeNote.hidden = false;
      resumeNote.textContent =
        "已保存 " + answeredCount + "/" + DATA.questions.length + " 题 · 从第 " + (state.index + 1) + " 题继续";
      return;
    }

    startBtnText.textContent = "开始测试";
    resumeNote.hidden = true;
    resumeNote.textContent = "";
  }

  function goHome() {
    clearTimeout(advanceTimer);
    state.isAdvancing = false;
    showView("landing");
    updateLandingState();
  }

  function startTest() {
    if (state.completed) {
      showResult();
      return;
    }

    state.index = firstUnansweredIndex();
    showView("quiz");
    renderQuestion();
    track(Object.keys(state.answers).length ? "test_resume" : "test_start", {
      from_question: state.index + 1
    });
  }

  function renderQuestion() {
    const question = DATA.questions[state.index];
    if (!question) return;

    qCounter.textContent = pad2(state.index + 1) + " / " + pad2(DATA.questions.length);
    qNumber.textContent = "Q." + pad2(state.index + 1);
    qText.textContent = question.text;

    options.innerHTML = DATA.options
      .map((option, index) => {
        const selected = state.answers[question.id] === option.value;
        return (
          '<button type="button" class="option' + (selected ? " is-selected" : "") + '"' +
          ' role="radio" aria-checked="' + (selected ? "true" : "false") + '"' +
          ' data-value="' + option.value + '">' +
            '<span class="option-letter">' + String.fromCharCode(65 + index) + "</span>" +
            '<span class="option-text">' + escapeHTML(option.label) + "</span>" +
            '<svg class="option-check" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
              '<path d="M3 8.5 6.2 11.5 13 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
            "</svg>" +
          "</button>"
        );
      })
      .join("");

    updateSegments();
    prevBtn.style.visibility = state.index === 0 ? "hidden" : "visible";
    $("#quizBack").setAttribute("aria-label", state.index === 0 ? "退出测试" : "上一题");

    [qText, options].forEach((element) => {
      element.classList.remove("q-enter");
      void element.offsetWidth;
      element.classList.add("q-enter");
    });

    window.scrollTo(0, 0);
  }

  function updateSegments() {
    const currentQuestion = DATA.questions[state.index];
    Array.prototype.forEach.call(segments.children, (segment, index) => {
      const question = DATA.questions[index];
      let className = "";
      if (question && state.answers[question.id]) className = "is-done";
      if (currentQuestion && question && question.id === currentQuestion.id) className = "is-current";
      segment.className = className;
    });
  }

  function selectOption(value) {
    if (state.isAdvancing) return;
    const question = DATA.questions[state.index];
    if (!question) return;

    state.answers[question.id] = Number(value);
    saveState();

    $$(".option", options).forEach((button) => {
      const selected = Number(button.dataset.value) === Number(value);
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-checked", selected ? "true" : "false");
    });
    updateSegments();
    track("question_answer", { qid: question.id, dim: question.dim, value: Number(value) });

    state.isAdvancing = true;
    advanceTimer = setTimeout(() => {
      state.isAdvancing = false;
      if (state.index < DATA.questions.length - 1) {
        state.index += 1;
        renderQuestion();
      } else {
        finishTest();
      }
    }, reduceMotion ? 100 : 280);
  }

  function goPrevious() {
    clearTimeout(advanceTimer);
    state.isAdvancing = false;
    if (state.index === 0) {
      goHome();
      return;
    }
    state.index -= 1;
    renderQuestion();
  }

  function finishTest() {
    const missingIndex = DATA.questions.findIndex((question) => !state.answers[question.id]);
    if (missingIndex !== -1) {
      state.index = missingIndex;
      renderQuestion();
      return;
    }

    state.completed = true;
    state.currentResult = calcResult();
    if (IS_FREE_BUILD) state.unlocked = true;
    saveState();
    showView("analyzing");
    runAnalysis();
    track("test_complete", { total: state.currentResult.total, tier: state.currentResult.tier.name });
  }

  function runAnalysis() {
    analysisTimers.forEach((timer) => clearTimeout(timer));
    analysisTimers = [];

    const steps = [
      { text: "读取你的 20 个选择…", width: "18%" },
      { text: "计算 5 个维度…", width: "44%" },
      { text: "匹配你的恋爱人格…", width: "73%" },
      { text: "报告生成完毕", width: "100%" }
    ];
    const duration = reduceMotion ? 480 : 1780;
    const gap = duration / steps.length;

    steps.forEach((step, index) => {
      const timer = setTimeout(() => {
        analyzeStep.textContent = step.text;
        analyzeBar.style.width = step.width;
      }, index * gap);
      analysisTimers.push(timer);
    });

    const finishTimer = setTimeout(() => {
      showResult();
    }, duration + 120);
    analysisTimers.push(finishTimer);
  }

  function showResult() {
    if (!state.completed) {
      startTest();
      return;
    }
    if (!state.currentResult) state.currentResult = calcResult();
    renderResult();
  }

  /* ======================= 结果页 ======================= */
  function heroHTML(result) {
    const tier = result.tier;
    const persona = result.persona;
    const topDim = result.dims[result.topKey];
    const keywords = tier.keywords.map((keyword) => "<span>" + escapeHTML(keyword) + "</span>").join("");

    return (
      '<div class="report-hero">' +
        '<p class="report-kicker">YOUR INDEX / 渣女指数</p>' +
        '<div class="gauge-wrap">' +
          '<svg class="gauge" viewBox="0 0 242 242" role="img" aria-label="渣女指数 ' + result.total + ' 分">' +
            '<defs>' +
              '<linearGradient id="gaugeGrad" x1="0" y1="0" x2="1" y2="1">' +
                '<stop offset="0" stop-color="#ff4d6d"/>' +
                '<stop offset="0.56" stop-color="#ff8a8a"/>' +
                '<stop offset="1" stop-color="#ffcf9a"/>' +
              "</linearGradient>" +
            "</defs>" +
            '<circle class="gauge-track" cx="121" cy="121" r="100" transform="rotate(135 121 121)" stroke-dasharray="471.24 157.08"/>' +
            '<circle class="gauge-value" id="gaugeValue" cx="121" cy="121" r="100" transform="rotate(135 121 121)" stroke-dasharray="471.24 157.08" stroke-dashoffset="471.24"/>' +
          "</svg>" +
          '<div class="gauge-center">' +
            '<span class="gauge-number" id="gaugeNumber">0</span>' +
            '<span class="gauge-unit">/ 100</span>' +
            '<span class="gauge-caption">渣女指数</span>' +
          "</div>" +
        "</div>" +
        '<h2 class="result-title">' + escapeHTML(tier.name) + "</h2>" +
        '<p class="result-tagline">' + escapeHTML(tier.tagline) + "</p>" +
        '<div class="keyword-row">' + keywords + "</div>" +
        '<p class="result-summary">' + escapeHTML(tier.summary) + "</p>" +
        '<div class="score-note">' +
          "<b>说明</b>" +
          "<span>分数越高，只代表你越习惯在关系里保留主动权，不代表你是“坏人”；分数低也不代表无趣。测试只描述倾向，不定义你。</span>" +
        "</div>" +
        '<div class="weapon-card" data-glyph="' + escapeHTML(persona.name.slice(-1)) + '">' +
          '<div class="weapon-label">YOUR MAIN WEAPON / 你的主武器</div>' +
          '<div class="weapon-head"><strong>' + escapeHTML(persona.name) + "</strong>" +
            "<span>" + escapeHTML(topDim.name) + " TOP 1</span></div>" +
          "<p>" + escapeHTML(persona.line) + "</p>" +
        "</div>" +
      "</div>"
    );
  }

  function lockedHTML() {
    const price = Number(DATA.price).toFixed(2);
    const redeemMode = isRedeemOnly();
    const channelName = isPlatformChannel() ? platformName() : "抖音 / 闲鱼";
    const cta = redeemMode ? "输入兑换码解锁" : "¥" + price + " 解锁完整报告";
    const note = redeemMode
      ? "在" + channelName + "下单后，卖家会发给你兑换码"
      : "一次付费 · 永久查看 · 不自动续费";
    return (
      '<section class="locked-panel" id="paywall">' +
        '<div class="locked-preview" aria-hidden="true">' +
          '<div class="preview-head"><span class="preview-dot"></span><span class="preview-line w42"></span></div>' +
          '<svg class="preview-radar-svg" viewBox="0 0 220 184" aria-hidden="true">' +
            '<g class="preview-grid">' +
              '<polygon points="110,16 204,84 168,170 52,170 16,84"/>' +
              '<polygon points="110,44 178,93 152,150 68,150 42,93"/>' +
              '<polygon points="110,72 153,103 137,130 83,130 67,103"/>' +
              '<line x1="110" y1="93" x2="110" y2="16"/>' +
              '<line x1="110" y1="93" x2="204" y2="84"/>' +
              '<line x1="110" y1="93" x2="168" y2="170"/>' +
              '<line x1="110" y1="93" x2="52" y2="170"/>' +
              '<line x1="110" y1="93" x2="16" y2="84"/>' +
            "</g>" +
            '<polygon class="preview-shape" points="110,26 188,88 156,153 63,153 32,88"/>' +
            '<circle class="preview-dot" cx="110" cy="26" r="2.7"/>' +
            '<circle class="preview-dot" cx="188" cy="88" r="2.7"/>' +
            '<circle class="preview-dot" cx="156" cy="153" r="2.7"/>' +
            '<circle class="preview-dot" cx="63" cy="153" r="2.7"/>' +
            '<circle class="preview-dot" cx="32" cy="88" r="2.7"/>' +
          "</svg>" +
          '<div class="preview-bars">' +
            [72, 48, 66, 55, 61].map(function (width) {
              return '<div class="preview-bar-row"><span class="preview-line w60" style="width:58px"></span><i style="width:' + width + '%"></i></div>';
            }).join("") +
          "</div>" +
        "</div>" +
        '<div class="lock-content">' +
          '<div class="lock-icon" aria-hidden="true">' +
            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">' +
              '<rect x="5" y="10" width="14" height="10" rx="2"/>' +
              '<path d="M8 10V7a4 4 0 0 1 8 0v3" stroke-linecap="round"/>' +
            "</svg>" +
          "</div>" +
          "<h3>完整报告已生成</h3>" +
          "<p>你的五维分布、3 个高光、3 个雷区，以及最容易栽在谁手里，都在这份报告里。</p>" +
          '<button class="btn btn-primary" type="button" data-action="unlock">' +
            cta + ' <span class="btn-arrow">→</span>' +
          "</button>" +
          "<small>" + note + "</small>" +
        "</div>" +
      "</section>"
    );
  }

  function radarSVG(result) {
    const cx = 170;
    const cy = 152;
    const radius = 94;
    const order = DATA.dimensionOrder;
    const pointAt = (index, scale) => {
      const angle = ((-90 + index * 72) * Math.PI) / 180;
      return {
        x: cx + Math.cos(angle) * radius * scale,
        y: cy + Math.sin(angle) * radius * scale
      };
    };

    const rings = [0.25, 0.5, 0.75, 1].map((scale) => {
      const points = order.map((key, index) => {
        const point = pointAt(index, scale);
        return point.x.toFixed(1) + "," + point.y.toFixed(1);
      }).join(" ");
      return '<polygon class="radar-grid" points="' + points + '"/>';
    }).join("");

    const axes = order.map((key, index) => {
      const point = pointAt(index, 1);
      return '<line class="radar-axis" x1="' + cx + '" y1="' + cy + '" x2="' + point.x.toFixed(1) + '" y2="' + point.y.toFixed(1) + '"/>';
    }).join("");

    const shapePoints = order.map((key, index) => {
      const point = pointAt(index, result.dims[key].score / 100);
      return point.x.toFixed(1) + "," + point.y.toFixed(1);
    }).join(" ");

    const dots = order.map((key, index) => {
      const point = pointAt(index, result.dims[key].score / 100);
      return '<circle class="radar-dot" cx="' + point.x.toFixed(1) + '" cy="' + point.y.toFixed(1) + '" r="2.8"/>';
    }).join("");

    const labels = order.map((key, index) => {
      const dim = result.dims[key];
      const angle = ((-90 + index * 72) * Math.PI) / 180;
      const labelRadius = radius + 27;
      const x = cx + Math.cos(angle) * labelRadius;
      const y = cy + Math.sin(angle) * labelRadius;
      let anchor = "middle";
      if (x > cx + 6) anchor = "start";
      if (x < cx - 6) anchor = "end";
      return (
        '<text class="radar-label" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" text-anchor="' + anchor + '">' +
          escapeHTML(dim.short) + '<tspan class="radar-score"> ' + dim.score + "</tspan>" +
        "</text>"
      );
    }).join("");

    return (
      '<svg class="radar" viewBox="0 0 340 300" role="img" aria-label="五维分布雷达图">' +
        rings + axes +
        '<polygon class="radar-shape" points="' + shapePoints + '"/>' +
        dots + labels +
      "</svg>"
    );
  }

  function fullHTML(result) {
    const tier = result.tier;
    const topDim = result.dims[result.topKey];
    const lowDim = result.dims[result.lowKey];
    const lowCopy = lowDim.score >= 60
      ? "你的五项都在 60 分以上，软肋藏得很深。真要说，" + lowDim.name + "是你相对最容易被读懂的一项：" + lowDim.mid
      : lowDim[lowDim.band];

    const dimRows = DATA.dimensionOrder.map((key) => {
      const dim = result.dims[key];
      return (
        '<div class="dim-row">' +
          '<div class="dim-head"><span class="dim-name">' + escapeHTML(dim.name) + "</span>" +
            '<span class="dim-score">' + dim.score + "</span></div>" +
          '<div class="dim-bar"><i data-width="' + dim.score + '"></i></div>' +
          '<p class="dim-copy">' + escapeHTML(dim[dim.band]) + "</p>" +
        "</div>"
      );
    }).join("");

    const strengthList = tier.strengths.map((item) => "<li>" + escapeHTML(item) + "</li>").join("");
    const riskList = tier.risks.map((item) => "<li>" + escapeHTML(item) + "</li>").join("");

    return (
      '<section class="panel">' +
        '<div class="section-head"><span class="section-no">01</span>' +
          '<div><p class="section-kicker">FIVE DIMENSIONS</p><h3>你的五维分布</h3></div></div>' +
        '<div class="radar-wrap">' + radarSVG(result) + "</div>" +
        '<div class="dims">' + dimRows + "</div>" +
        '<div class="softspot">' +
          '<div class="softspot-label">YOUR SOFT SPOT / 你的软肋</div>' +
          "<strong>" + escapeHTML(lowDim.name) + " · " + lowDim.score + " 分</strong>" +
          "<p>" + escapeHTML(lowCopy) + "</p>" +
        "</div>" +
      "</section>" +
      '<section class="panel">' +
        '<div class="section-head"><span class="section-no">02</span>' +
          '<div><p class="section-kicker">LIGHT &amp; SHADOW</p><h3>你的高光与雷区</h3></div></div>' +
        '<div class="list-block"><div class="list-label">你藏不住的高光</div><ul>' + strengthList + "</ul></div>" +
        '<div class="list-block"><div class="list-label">容易翻车的点</div><ul>' + riskList + "</ul></div>" +
        '<p style="margin-top:13px;font-size:9px;line-height:1.7;color:var(--muted-2)">主武器：' +
          escapeHTML(topDim.name) + " · " + escapeHTML(result.persona.name) + "</p>" +
      "</section>" +
      '<section class="panel">' +
        '<div class="section-head"><span class="section-no">03</span>' +
          '<div><p class="section-kicker">PRESCRIPTION</p><h3>给你的恋爱处方</h3></div></div>' +
        '<div class="prescription"><p>' + escapeHTML(tier.prescription) + "</p></div>" +
        '<div class="catch-card">' +
          '<span class="catch-label">THE ONE WHO GETS YOU</span>' +
          "<strong>" + escapeHTML(tier.catchLine) + "</strong>" +
          "<p>" + escapeHTML(tier.yourType) + "</p>" +
        "</div>" +
      "</section>" +
      '<div class="share-cta">' +
        "<h3>把这张“人格名片”发出去</h3>" +
        "<p>让闺蜜猜猜你是哪一种，看看谁最不服。</p>" +
        '<div class="share-actions">' +
          '<button class="btn btn-primary" type="button" data-action="poster">保存海报</button>' +
          '<button class="btn btn-ghost" type="button" data-action="share">分享给闺蜜</button>' +
        "</div>" +
      "</div>" +
      '<div class="report-end">' +
        "<p>" + escapeHTML(DATA.disclaimer) + "</p>" +
        '<button class="text-btn" type="button" data-action="restart">重新测一次</button>' +
      "</div>"
    );
  }

  function renderResult() {
    const result = state.currentResult;
    if (!result) return;

    resultHero.innerHTML = heroHTML(result);

    if (IS_FREE_BUILD) {
      reportLocked.hidden = true;
      reportLocked.innerHTML = "";
      fullReport.innerHTML = fullHTML(result);
      fullReport.hidden = false;
      stickyPay.hidden = true;
    } else if (state.unlocked) {
      reportLocked.hidden = true;
      reportLocked.innerHTML = "";
      fullReport.innerHTML = fullHTML(result);
      fullReport.hidden = false;
      stickyPay.hidden = true;
    } else {
      fullReport.hidden = true;
      fullReport.innerHTML = "";
      reportLocked.innerHTML = lockedHTML();
      reportLocked.hidden = false;
      stickyPay.hidden = false;
    }

    applyPrices();
    applySalesChannel();
    showView("result");

    window.setTimeout(function () {
      animateGauge(result.total);
      animateBars();
    }, 80);

    track("result_view", {
      total: result.total,
      tier: result.tier.name,
      persona: result.persona.name,
      unlocked: state.unlocked
    });
  }

  function animateGauge(score) {
    const circle = document.getElementById("gaugeValue");
    const number = document.getElementById("gaugeNumber");
    if (!circle || !number) return;

    const circumference = 2 * Math.PI * 100;
    const arc = circumference * 0.75;
    const safeScore = Math.max(0, Math.min(100, Number(score) || 0));
    const target = arc * (1 - safeScore / 100);

    circle.style.strokeDasharray = arc + " " + (circumference - arc);
    circle.style.strokeDashoffset = String(arc);
    void circle.getBoundingClientRect();
    window.requestAnimationFrame(function () {
      circle.style.strokeDashoffset = String(target);
    });

    if (reduceMotion) {
      number.textContent = String(safeScore);
      return;
    }

    const start = performance.now();
    const duration = 1400;
    function frame(now) {
      const progress = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      number.textContent = String(Math.round(safeScore * eased));
      if (progress < 1) window.requestAnimationFrame(frame);
    }
    window.requestAnimationFrame(frame);
  }

  function animateBars() {
    $$(".dim-bar i").forEach(function (bar, index) {
      const width = bar.dataset.width || "0";
      window.setTimeout(function () {
        bar.style.width = width + "%";
      }, reduceMotion ? 0 : 180 + index * 90);
    });
  }

  /* ======================= 支付 / 解锁 ======================= */
  function applyPrices() {
    const price = Number(DATA.price).toFixed(2);
    const featurePrice = document.getElementById("featurePrice");
    const sheetPrice = document.getElementById("sheetPrice");

    if (featurePrice) {
      featurePrice.textContent = IS_FREE_BUILD ? (IS_OFFLINE ? "离线版" : "免费") : "¥" + price;
    }
    if (stickyPrice) stickyPrice.textContent = price;
    if (sheetPrice) sheetPrice.textContent = price;
    if (payConfirmText && !state.paymentBusy) payConfirmText.textContent = "确认支付 ¥" + price;
    $$("[data-price]").forEach(function (element) {
      element.textContent = price;
    });
  }

  function applyBuildMode() {
    document.body.dataset.buildMode = BUILD_MODE;
    if (!IS_FREE_BUILD) return;

    const featurePrice = document.getElementById("featurePrice");
    const featureNote = document.getElementById("featureNote");
    const ctaMeta = document.getElementById("ctaMeta");
    const footerNotice = document.getElementById("footerNotice");

    if (featurePrice) featurePrice.textContent = IS_OFFLINE ? "离线版" : "免费";
    if (featureNote) featureNote.textContent = IS_OFFLINE ? "无需联网 · 双击打开" : "完整报告 · 无需付费";
    if (ctaMeta) {
      ctaMeta.textContent = IS_OFFLINE
        ? "20 道题 · 约 2 分钟 · 无需联网，打开即测"
        : "20 道题 · 约 2 分钟 · 免费查看完整报告";
    }
    if (footerNotice) {
      footerNotice.textContent = IS_OFFLINE
        ? "离线版：文件由卖家提供，请勿转卖或公开分享。"
        : "免费版：完整报告直接查看，可分享给闺蜜一起测。";
    }

    document.title = DATA.title + (IS_OFFLINE ? " · 离线版" : " · 免费版");
    stickyPay.hidden = true;
    track("build_mode", { mode: BUILD_MODE });
  }

  function applySalesChannel() {
    if (IS_FREE_BUILD) {
      stickyPay.hidden = true;
      return;
    }

    const redeemMode = isRedeemOnly();

    if (redeemMode) {
      stickyLabel.textContent = "平台订单";
      stickyCurrency.hidden = true;
      stickyPrice.textContent = "兑换码";
      stickyPrice.classList.add("is-text");
      unlockBtnText.textContent = "输入兑换码";
    } else {
      stickyLabel.textContent = "完整报告";
      stickyCurrency.hidden = false;
      stickyPrice.textContent = Number(DATA.price).toFixed(2);
      stickyPrice.classList.remove("is-text");
      unlockBtnText.textContent = "解锁完整报告";
    }
  }

  function applyPaymentMode() {
    const demoNote = document.getElementById("demoNote");
    if (demoNote) demoNote.hidden = !APP_CONFIG.demoPayment;
    if (redeemDemoNote) redeemDemoNote.hidden = !APP_CONFIG.demoPayment;
    selectPayMethod(state.selectedPayMethod);
  }

  function selectPayMethod(method) {
    const selected = method === "alipay" ? "alipay" : "wechat";
    state.selectedPayMethod = selected;
    $$(".pay-method", payMethodList).forEach(function (button) {
      const active = button.dataset.payMethod === selected;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", active ? "true" : "false");
      const radio = $(".radio", button);
      if (radio) radio.classList.toggle("is-on", active);
    });
  }

  function openPay(source) {
    if (state.unlocked || IS_FREE_BUILD) return;

    // 成品默认：不接站外支付，统一走兑换码。
    if (isRedeemOnly()) {
      openRedeem(source || "redeem");
      return;
    }

    sheetBackdrop.hidden = false;
    paySheet.hidden = false;
    paySheet.scrollTop = 0;
    document.body.classList.add("is-locked");
    window.setTimeout(function () {
      payConfirm.focus();
    }, 60);
    track("paywall_view", {
      source: source || "unknown",
      channel: APP_CONFIG.channel,
      method: state.selectedPayMethod,
      total: state.currentResult ? state.currentResult.total : null
    });
  }

  function closePay(force) {
    if (state.paymentBusy && !force) return;
    paySheet.hidden = true;
    sheetBackdrop.hidden = true;
    document.body.classList.remove("is-locked");
  }

  function resetPayButton() {
    payConfirm.disabled = false;
    payConfirmText.textContent = "确认支付 ¥" + Number(DATA.price).toFixed(2);
    payArrow.hidden = false;
  }

  async function handlePay() {
    if (state.paymentBusy || state.unlocked || IS_FREE_BUILD) return;
    if (isRedeemOnly()) {
      openRedeem("pay");
      return;
    }

    const method = state.selectedPayMethod;
    state.paymentBusy = true;
    payConfirm.disabled = true;
    payConfirmText.textContent = "支付处理中…";
    payArrow.hidden = true;
    track("pay_click", {
      price: Number(DATA.price),
      method: method,
      channel: APP_CONFIG.channel,
      total: state.currentResult ? state.currentResult.total : null
    });

    try {
      if (APP_CONFIG.demoPayment) {
        await sleep(950);
        completeUnlock({ mode: "demo", method: method, channel: APP_CONFIG.channel });
        return;
      }

      const order = await createOrder(method);
      if (!order || order.ok !== true) throw new Error((order && order.error) || "CREATE_ORDER_FAILED");

      if (order.payUrl) {
        try {
          localStorage.setItem(
            PENDING_ORDER_KEY,
            JSON.stringify({ orderId: order.orderId, channel: order.channel || APP_CONFIG.channel, ts: Date.now() })
          );
        } catch (error) {
          // 忽略隐私模式下的存储失败。
        }
        window.location.href = order.payUrl;
        return;
      }

      if (order.demo) {
        // 前端已关闭演示支付，服务端却还是 demo：不能免费放行。
        throw new Error("SERVER_PAYMENT_MODE_MISMATCH");
      }

      await requestPayment(order);
      completeUnlock({ mode: "live", method: method, channel: APP_CONFIG.channel, orderId: order.orderId });
    } catch (error) {
      console.error("[zhanv] payment failed:", error);
      state.paymentBusy = false;
      resetPayButton();
      track("pay_fail", {
        method: method,
        message: String(error && error.message ? error.message : error)
      });
      showToast("支付未完成，请稍后再试或使用兑换码");
    }
  }

  function completeUnlock(meta) {
    if (state.unlocked) return;

    state.unlocked = true;
    state.paymentBusy = false;
    state.redeemBusy = false;
    state.entitlementSource = (meta && meta.mode) || "unknown";
    if (!state.currentResult && state.completed) state.currentResult = calcResult();
    saveState();
    closePay(true);
    closeRedeem(true);
    resetPayButton();
    renderResult();

    const isRedeem = meta && meta.mode === "redeem";
    if (isRedeem) {
      track("redeem_success", Object.assign({ channel: APP_CONFIG.channel }, meta || {}));
    } else {
      track("pay_success", Object.assign({ price: Number(DATA.price) }, meta || {}));
    }
    showConfetti();
    showToast(isRedeem ? "兑换成功 · 完整报告已解锁" : "支付成功 · 完整报告已生成");
    window.setTimeout(function () {
      if (fullReport && !fullReport.hidden) {
        fullReport.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
      }
    }, 360);
  }

  /* ---------------- 兑换码 ---------------- */

  function openRedeem(source) {
    if (state.unlocked || state.paymentBusy || IS_FREE_BUILD) return;
    closePay(true);
    redeemModal.hidden = false;
    redeemError.hidden = true;
    redeemInput.value = "";
    redeemConfirm.disabled = false;
    redeemConfirm.textContent = "解锁完整报告";
    redeemIntro.textContent = isPlatformChannel()
      ? "在" + platformName() + "下单后，卖家会发给你一串兑换码；输入后解锁完整报告。"
      : "在抖音 / 闲鱼下单后，卖家会发给你一串兑换码；输入后解锁完整报告。";
    redeemDemoNote.hidden = true;
    document.body.classList.add("is-locked");
    window.setTimeout(function () {
      redeemInput.focus();
    }, 60);
    track("redeem_open", {
      source: source || "unknown",
      channel: APP_CONFIG.channel,
      total: state.currentResult ? state.currentResult.total : null
    });
  }

  function closeRedeem(force) {
    if (state.redeemBusy && !force) return;
    redeemModal.hidden = true;
    document.body.classList.remove("is-locked");
  }

  async function handleRedeem() {
    if (state.redeemBusy || state.unlocked || IS_FREE_BUILD) return;

    const code = String(redeemInput.value || "").trim().toUpperCase();
    if (!code) {
      showRedeemError("请先输入兑换码");
      redeemInput.focus();
      return;
    }
    if (code.length < 6) {
      showRedeemError("兑换码格式不对，请检查后重试");
      return;
    }

    state.redeemBusy = true;
    redeemConfirm.disabled = true;
    redeemConfirm.textContent = "验证中…";
    redeemError.hidden = true;
    track("redeem_submit", { channel: APP_CONFIG.channel, code_length: code.length });

    try {
      const response = await fetch("/api/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code })
      });
      const data = await response.json().catch(function () {
        return {};
      });

      if (!response.ok || !data.ok) {
        throw new Error(data.error || "INVALID_OR_USED_CODE");
      }

      completeUnlock({
        mode: "redeem",
        channel: APP_CONFIG.channel,
        platform: isPlatformChannel() ? APP_CONFIG.channel : "platform"
      });
    } catch (error) {
      console.error("[zhanv] redeem failed:", error);
      const isNetworkError = error instanceof TypeError;
      showRedeemError(
        isNetworkError
          ? "兑换服务暂时不可用，请检查网络或稍后再试"
          : "兑换码无效或已被使用，请核对后重试"
      );
      track("redeem_fail", { channel: APP_CONFIG.channel, message: String(error && error.message ? error.message : error) });
      redeemConfirm.disabled = false;
      redeemConfirm.textContent = "解锁完整报告";
    } finally {
      state.redeemBusy = false;
    }
  }

  function showRedeemError(message) {
    redeemError.textContent = message;
    redeemError.hidden = false;
  }

  /*
   * 生产环境接入说明：
   * 1) createOrder 必须是服务端接口：金额不由前端决定，服务端按商品 id 定价；
   * 2) 微信/支付宝下单和签名在服务端 payment-adapter.js 中完成；
   * 3) 前端只负责跳转到 payUrl，或在 SDK 环境中调起支付；
   * 4) 支付结果必须以服务端回调验签为准；
   * 5) localStorage 只能做体验缓存，不能作为唯一权限凭证。
   */
  async function createOrder(method) {
    const response = await fetch("/api/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        product: "zhanv-report",
        method: method,
        channel: APP_CONFIG.channel
      })
    });
    const data = await response.json().catch(function () {
      return {};
    });
    if (!response.ok) {
      throw new Error(data.message || data.error || "CREATE_ORDER_FAILED");
    }
    return data;
  }

  async function requestPayment(order) {
    if (order && order.payUrl) {
      window.location.href = order.payUrl;
      return;
    }
    if (window.ZHANV_PAY && typeof window.ZHANV_PAY.pay === "function") {
      const result = await window.ZHANV_PAY.pay({
        order: order,
        product: "zhanv-report"
      });
      if (!result || result.ok !== true) throw new Error("PAY_CANCELLED");
      return;
    }
    throw new Error("PAYMENT_NOT_CONFIGURED");
  }

  /* 支付平台跳回本站后，用订单号查询是否已支付。 */
  async function checkPendingOrder() {
    if (IS_FREE_BUILD) return;

    let pending = null;
    try {
      pending = JSON.parse(localStorage.getItem(PENDING_ORDER_KEY) || "null");
    } catch (error) {
      pending = null;
    }

    const params = new URLSearchParams(window.location.search);
    const orderId = params.get("order") || (pending && pending.orderId);
    if (!orderId) return;

    try {
      const response = await fetch("/api/orders/" + encodeURIComponent(orderId));
      const data = await response.json().catch(function () {
        return {};
      });
      if (response.ok && data.ok && data.order && data.order.status === "paid") {
        localStorage.removeItem(PENDING_ORDER_KEY);
        if (state.completed) {
          if (!state.currentResult) state.currentResult = calcResult();
          completeUnlock({ mode: "online", orderId: orderId, channel: APP_CONFIG.channel });
        }
      }
    } catch (error) {
      // 查询失败不打扰用户，下次打开再试。
    }
  }

  /* ======================= 分享 / 海报 ======================= */
  function shareResult() {
    if (!state.currentResult) return;
    const result = state.currentResult;
    const text =
      "我的渣女指数是 " + result.total + " 分，测出来是「" + result.tier.name + " · " +
      result.persona.name + "」。你呢？";
    const canShareUrl = window.location.protocol !== "file:";
    let url = "";
    if (canShareUrl) {
      const shareUrl = new URL(window.location.href);
      shareUrl.searchParams.delete("channel");
      shareUrl.searchParams.delete("order");
      shareUrl.hash = "";
      url = shareUrl.toString();
    }

    track("share_click", { total: result.total, tier: result.tier.name, build: BUILD_MODE });

    if (navigator.share) {
      const payload = { title: DATA.title, text: text };
      if (url) payload.url = url;
      navigator.share(payload).then(function () {
        track("share_success", { channel: "native" });
      }).catch(function () {
        // 用户取消分享时不打扰。
      });
      return;
    }

    copyText(url ? text + " " + url : text);
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () {
        showToast("文案已复制，去发给闺蜜吧");
      }).catch(function () {
        fallbackCopy(text);
      });
      return;
    }
    fallbackCopy(text);
  }

  function fallbackCopy(text) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    try {
      document.execCommand("copy");
      showToast("文案已复制，去发给闺蜜吧");
    } catch (error) {
      showToast("请截屏保存，或长按复制链接");
    }
    document.body.removeChild(textarea);
  }

  function roundRect(ctx, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
  }

  function wrapText(ctx, text, maxWidth, maxLines) {
    const characters = Array.from(String(text));
    const lines = [];
    let line = "";

    for (let i = 0; i < characters.length; i += 1) {
      const test = line + characters[i];
      if (ctx.measureText(test).width > maxWidth && line) {
        lines.push(line);
        line = characters[i];
        if (lines.length === maxLines) {
          const rest = line + characters.slice(i + 1).join("");
          if (rest) {
            let last = lines[lines.length - 1];
            while (last && ctx.measureText(last + "…").width > maxWidth) {
              last = last.slice(0, -1);
            }
            lines[lines.length - 1] = last + "…";
          }
          return lines;
        }
      } else {
        line = test;
      }
    }

    if (line && lines.length < maxLines) lines.push(line);
    return lines;
  }

  function drawPoster(result) {
    const canvas = document.createElement("canvas");
    canvas.width = 750;
    canvas.height = 1334;
    const ctx = canvas.getContext("2d");
    const serif = '"Songti SC", "STSong", "SimSun", serif';
    const sans = '"Microsoft YaHei", "PingFang SC", sans-serif';

    // 背景
    const background = ctx.createLinearGradient(0, 0, 0, 1334);
    background.addColorStop(0, "#1b0d16");
    background.addColorStop(0.55, "#100810");
    background.addColorStop(1, "#08050a");
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, 750, 1334);

    const glow = ctx.createRadialGradient(610, 80, 0, 610, 80, 500);
    glow.addColorStop(0, "rgba(255,47,93,0.30)");
    glow.addColorStop(1, "rgba(255,47,93,0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, 750, 620);

    const glowBottom = ctx.createRadialGradient(110, 1250, 0, 110, 1250, 380);
    glowBottom.addColorStop(0, "rgba(167,139,250,0.12)");
    glowBottom.addColorStop(1, "rgba(167,139,250,0)");
    ctx.fillStyle = glowBottom;
    ctx.fillRect(0, 900, 500, 434);

    ctx.strokeStyle = "rgba(255,207,154,0.12)";
    ctx.lineWidth = 1;
    [115, 165, 215].forEach(function (radius) {
      ctx.beginPath();
      ctx.arc(640, 110, radius, 0, Math.PI * 2);
      ctx.stroke();
    });

    // 顶部品牌
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = "#ffcf9a";
    ctx.font = "600 14px " + sans;
    ctx.fillText("ZHANV INDEX / 2026", 64, 62);
    ctx.fillStyle = "#9f8791";
    ctx.font = "400 14px " + sans;
    ctx.fillText("测一测 · 你的渣女指数", 64, 88);

    ctx.strokeStyle = "rgba(255,255,255,0.12)";
    ctx.beginPath();
    ctx.moveTo(64, 132);
    ctx.lineTo(686, 132);
    ctx.stroke();

    // 标题
    ctx.fillStyle = "#fbf2f4";
    ctx.font = "700 50px " + serif;
    ctx.fillText("我的渣女指数", 64, 170);

    // 分数
    ctx.fillStyle = "#ffcf9a";
    ctx.font = "600 15px " + sans;
    ctx.fillText("YOUR SCORE / 100", 64, 278);

    const numberText = String(result.total);
    ctx.font = "800 184px " + sans;
    const numberWidth = ctx.measureText(numberText).width;
    const scoreGradient = ctx.createLinearGradient(0, 300, 0, 500);
    scoreGradient.addColorStop(0, "#fffaf5");
    scoreGradient.addColorStop(0.55, "#ffc9d2");
    scoreGradient.addColorStop(1, "#ff5f7d");
    ctx.fillStyle = scoreGradient;
    ctx.fillText(numberText, 58, 302);

    ctx.fillStyle = "#9f8791";
    ctx.font = "500 28px " + sans;
    ctx.fillText("/ 100", 58 + numberWidth + 18, 430);

    // 称号
    ctx.fillStyle = "#fbf2f4";
    ctx.font = "700 62px " + serif;
    ctx.fillText(result.tier.name, 64, 545);

    ctx.fillStyle = "#ffcf9a";
    ctx.font = "400 23px " + sans;
    ctx.fillText(result.tier.tagline, 64, 620);

    // 关键词
    let chipX = 64;
    const chipY = 660;
    ctx.font = "500 16px " + sans;
    result.tier.keywords.forEach(function (keyword) {
      const chipWidth = ctx.measureText(keyword).width + 32;
      if (chipX + chipWidth > 686) return;
      roundRect(ctx, chipX, chipY, chipWidth, 32, 16);
      ctx.fillStyle = "rgba(255,207,154,0.07)";
      ctx.fill();
      ctx.strokeStyle = "rgba(255,207,154,0.22)";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = "#d9c4cc";
      ctx.fillText(keyword, chipX + 16, chipY + 8);
      chipX += chipWidth + 9;
    });

    // 摘要
    ctx.fillStyle = "#c7b3ba";
    ctx.font = "400 20px " + sans;
    const summaryLines = wrapText(ctx, result.tier.summary, 620, 3);
    summaryLines.forEach(function (line, index) {
      ctx.fillText(line, 64, 716 + index * 33);
    });

    // 五维
    const dimsTop = 716 + summaryLines.length * 33 + 36;
    ctx.fillStyle = "#fbf2f4";
    ctx.font = "600 23px " + serif;
    ctx.fillText("五维分布", 64, dimsTop);
    const dimsTitleWidth = ctx.measureText("五维分布").width;

    ctx.fillStyle = "#715d66";
    ctx.font = "500 12px " + sans;
    ctx.fillText("FIVE DIMENSIONS", 64 + dimsTitleWidth + 28, dimsTop + 7);

    const rowStart = dimsTop + 48;
    DATA.dimensionOrder.forEach(function (key, index) {
      const dim = result.dims[key];
      const rowY = rowStart + index * 48;
      ctx.fillStyle = "#d9c4cc";
      ctx.font = "500 18px " + sans;
      ctx.textAlign = "left";
      ctx.fillText(dim.name, 64, rowY);

      ctx.fillStyle = "rgba(255,255,255,0.08)";
      roundRect(ctx, 210, rowY + 7, 360, 8, 4);
      ctx.fill();

      const barGradient = ctx.createLinearGradient(210, 0, 570, 0);
      barGradient.addColorStop(0, "#ff4d6d");
      barGradient.addColorStop(1, "#ffcf9a");
      ctx.fillStyle = barGradient;
      roundRect(ctx, 210, rowY + 7, Math.max(8, 360 * dim.score / 100), 8, 4);
      ctx.fill();

      ctx.fillStyle = "#ffcf9a";
      ctx.font = "700 18px " + sans;
      ctx.textAlign = "right";
      ctx.fillText(String(dim.score), 686, rowY);
    });

    // 底部
    ctx.strokeStyle = "rgba(255,255,255,0.12)";
    ctx.beginPath();
    ctx.moveTo(64, 1150);
    ctx.lineTo(686, 1150);
    ctx.stroke();

    ctx.textAlign = "center";
    ctx.fillStyle = "#fbf2f4";
    ctx.font = "500 26px " + serif;
    ctx.fillText("爱没有标准答案，你也是。", 375, 1180);

    ctx.fillStyle = "#9f8791";
    ctx.font = "400 15px " + sans;
    const posterFooter = IS_OFFLINE
      ? "离线版 · 仅供购买者本人使用"
      : IS_FREE_BUILD
        ? "免费版 · 分享给闺蜜一起测"
        : "抖音搜索「测一测你的渣女指数」";
    ctx.fillText(posterFooter, 375, 1228);

    ctx.fillStyle = "#715d66";
    ctx.font = "400 12px " + sans;
    ctx.fillText("娱乐向测试 · 不构成心理诊断或个人评价", 375, 1266);

    ctx.fillStyle = "rgba(255,255,255,0.20)";
    ctx.font = "600 10px " + sans;
    ctx.fillText("ZHANV INDEX / 2026", 375, 1300);

    return canvas.toDataURL("image/png");
  }

  function showPoster() {
    if (!state.currentResult) return;
    try {
      posterUrl = drawPoster(state.currentResult);
      if (!posterUrl) throw new Error("EMPTY_POSTER");
      posterImage.src = posterUrl;
      downloadPoster.href = posterUrl;
      downloadPoster.download = "我的渣女指数-" + state.currentResult.total + ".png";
      posterModal.hidden = false;
      document.body.classList.add("is-locked");
      track("poster_view", { total: state.currentResult.total });
    } catch (error) {
      console.error("[zhanv] poster failed:", error);
      showToast("海报生成失败，请稍后重试");
    }
  }

  function closePoster() {
    posterModal.hidden = true;
    document.body.classList.remove("is-locked");
  }

  /* ======================= 动效 / 提示 ======================= */
  function showToast(message) {
    clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.add("is-show");
    toastTimer = window.setTimeout(function () {
      toast.classList.remove("is-show");
    }, 2300);
  }

  function showConfetti() {
    if (reduceMotion) return;
    const colors = ["#ff4d6d", "#ffcf9a", "#ff8fa5", "#a78bfa", "#fff2e8"];
    for (let i = 0; i < 30; i += 1) {
      const piece = document.createElement("span");
      piece.className = "confetti";
      piece.style.left = (8 + Math.random() * 84) + "vw";
      piece.style.top = (10 + Math.random() * 18) + "vh";
      piece.style.background = colors[i % colors.length];
      piece.style.setProperty("--drift", (Math.random() * 120 - 60).toFixed(0) + "px");
      piece.style.setProperty("--spin", (Math.random() * 480 - 240).toFixed(0) + "deg");
      piece.style.animationDuration = (1.5 + Math.random() * 0.7).toFixed(2) + "s";
      piece.style.animationDelay = (Math.random() * 0.18).toFixed(2) + "s";
      document.body.appendChild(piece);
      window.setTimeout(function () {
        piece.remove();
      }, 2500);
    }
  }

  /* ======================= 重新测试 ======================= */
  function restartTest() {
    const confirmed = window.confirm("重新测试会清空本次答案，已解锁的报告也需要重新解锁。确定重新开始吗？");
    if (!confirmed) return;

    state.answers = {};
    state.completed = false;
    state.unlocked = false;
    state.currentResult = null;
    state.entitlementSource = null;
    state.index = 0;
    state.isAdvancing = false;
    saveState();
    track("test_restart");
    showView("quiz");
    renderQuestion();
  }

  /* ======================= 事件绑定 ======================= */
  function bindEvents() {
    startBtn.addEventListener("click", function () {
      if (state.completed) showResult();
      else startTest();
    });

    $("#logoHome").addEventListener("click", function (event) {
      event.preventDefault();
      goHome();
    });

    $("#quizBack").addEventListener("click", function () {
      if (state.index === 0) {
        goHome();
      } else {
        goPrevious();
      }
    });

    $("#quizQuit").addEventListener("click", function () {
      const answered = Object.keys(state.answers).length;
      goHome();
      if (answered > 0) showToast("进度已保存，随时可以继续");
      track("quiz_quit", { answered: answered });
    });

    prevBtn.addEventListener("click", goPrevious);

    options.addEventListener("click", function (event) {
      const button = event.target.closest(".option");
      if (!button) return;
      selectOption(button.dataset.value);
    });

    $("#resultBack").addEventListener("click", goHome);
    $("#shareBtn").addEventListener("click", shareResult);
    $("#unlockBtn").addEventListener("click", function () {
      openPay("sticky_bar");
    });

    sheetBackdrop.addEventListener("click", function () {
      closePay(false);
    });
    $("#payClose").addEventListener("click", function () {
      closePay(false);
    });
    payConfirm.addEventListener("click", handlePay);

    payMethodList.addEventListener("click", function (event) {
      const button = event.target.closest("[data-pay-method]");
      if (!button) return;
      selectPayMethod(button.dataset.payMethod);
      track("pay_method_select", { method: state.selectedPayMethod });
    });

    $("#redeemClose").addEventListener("click", function () {
      closeRedeem(false);
    });
    redeemModal.addEventListener("click", function (event) {
      if (event.target === redeemModal) closeRedeem(false);
    });
    redeemConfirm.addEventListener("click", handleRedeem);
    redeemInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        handleRedeem();
      }
    });

    $("#posterClose").addEventListener("click", closePoster);
    posterModal.addEventListener("click", function (event) {
      if (event.target === posterModal) closePoster();
    });
    downloadPoster.addEventListener("click", function () {
      track("poster_download", { total: state.currentResult ? state.currentResult.total : null });
    });

    document.addEventListener("click", function (event) {
      const actionTarget = event.target.closest("[data-action]");
      if (!actionTarget) return;
      const action = actionTarget.dataset.action;

      if (action === "unlock") openPay("locked_panel");
      if (action === "redeem") openRedeem("redeem_link");
      if (action === "poster") showPoster();
      if (action === "share") shareResult();
      if (action === "restart") restartTest();
    });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        if (!posterModal.hidden) {
          closePoster();
          return;
        }
        if (!redeemModal.hidden) {
          closeRedeem(false);
          return;
        }
        if (!paySheet.hidden) {
          closePay(false);
        }
        return;
      }

      if (state.view !== "quiz" || !paySheet.hidden || !posterModal.hidden || !redeemModal.hidden) return;
      if (/^[1-5]$/.test(event.key)) {
        const button = $$(".option", options)[Number(event.key) - 1];
        if (button) {
          event.preventDefault();
          button.click();
        }
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (state.index > 0) goPrevious();
      }
    });
  }

  /* ======================= 初始化 ======================= */
  function init() {
    // 进度条格子
    segments.innerHTML = DATA.questions.map(function () {
      return "<i></i>";
    }).join("");

    applyPrices();
    applyPaymentMode();
    applySalesChannel();
    applyBuildMode();
    document.body.dataset.salesChannel = APP_CONFIG.channel;

    const saved = loadState();
    if (saved) {
      state.answers = saved.answers;
      state.completed = saved.completed;
      state.unlocked = saved.unlocked;
      state.entitlementSource = saved.entitlementSource || null;
      state.index = firstUnansweredIndex();

      // 如果答完了但上次在生成报告时退出，直接视为已完成。
      if (!state.completed && Object.keys(state.answers).length === DATA.questions.length) {
        state.completed = true;
        state.unlocked = false;
      }
      if (!state.completed) state.unlocked = false;
      saveState();
    }

    // 免费版和离线版没有付费墙，完成即完整报告。
    if (IS_FREE_BUILD) state.unlocked = true;

    updateLandingState();
    bindEvents();
    track("landing_view", { channel: APP_CONFIG.channel, build: BUILD_MODE });
    checkPendingOrder();
  }

  // 方便调试，可在控制台查看状态。
  window.ZHANV_APP = {
    state: state,
    calcResult: calcResult,
    showResult: showResult,
    openPay: openPay,
    closePay: closePay,
    showPoster: showPoster,
    restartTest: restartTest
  };

  init();
})();
