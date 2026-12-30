(() => {
  const DAYS = window.innerWidth < 768 ? 30 : 90;
  const BAR_HEIGHT = 34;
  const BAR_WIDTH = 3;
  const BAR_GAP = 2;

  const componentsEl = document.getElementById("components");
  const statusBanner = document.getElementById("status-banner");
  const statusBannerText = document.getElementById("status-banner-text");
  const statusBannerSub = document.getElementById("status-banner-sub");
  const siteDot = document.getElementById("site-dot");
  const detailPanel = document.getElementById("detail-panel");
  const detailContent = document.getElementById("detail-content");
  const detailClose = document.getElementById("detail-close");
  const pastIncidentsEl = document.getElementById("past-incidents");
  const tooltipEl = document.getElementById("tooltip");

  let categories = [];
  let assessments = new Map();
  const fullDayCache = new Map();
  const inFlightDays = new Map();
  let recentWarmPromise = null;

  // Vertical connector line from bar to tooltip (touch only)
  const connectorLine = document.createElement("div");
  connectorLine.className = "connector-line";
  document.body.appendChild(connectorLine);

  const COLORS = {
    green: "#76ad2a",
    yellow: "#e5a530",
    orange: "#e07a3a",
    red: "#d94040",
    empty: "#ccc",
  };

  const severityRank = { green: 0, yellow: 1, red: 2 };
  const statusWord = { green: "Operational", yellow: "Degraded Performance", red: "Major Outage" };

  function getDateRange(days) {
    const dates = [];
    const now = new Date();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      dates.push(d.toISOString().slice(0, 10));
    }
    return dates;
  }

  function formatDate(dateStr) {
    const d = new Date(dateStr + "T00:00:00");
    return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  }

  function formatDateLong(dateStr) {
    const d = new Date(dateStr + "T00:00:00");
    return d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  }

  function worstSeverity(severities) {
    let worst = "green";
    for (const s of severities) {
      if (severityRank[s] > severityRank[worst]) worst = s;
    }
    return worst;
  }

  // Tooltip state
  let activeBarSvg = null;
  let activeCursorLine = null;
  let activeCatId = null;
  let activeDateStr = null;
  let activeHasFull = false;
  let activeClientX = 0;
  let activeClientY = 0;
  let activeMode = "mouse"; // "mouse" | "touch" | "touch-pinned"
  let activePlacement = null; // "above" | "below"
  let hideTimer = 0;
  let lastTouchTime = 0;

  function clearHideTimer() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }
  }

  function scheduleHideTooltip() {
    clearHideTimer();
    hideTimer = setTimeout(() => {
      hideTimer = 0;
      if (!tooltipEl.matches(":hover")) {
        hideTooltip();
      }
    }, 120);
  }

  function choosePlacement(svgRect, mode) {
    const pad = 12;
    const margin = mode === "mouse" ? 8 : 22;
    const spaceAbove = svgRect.top - margin - pad;
    const spaceBelow = window.innerHeight - svgRect.bottom - margin - pad;
    return spaceAbove >= 260 || spaceAbove >= spaceBelow ? "above" : "below";
  }

  // Render tooltip DOM only when switching day/category or upgrading slim -> full
  function renderTooltipContent(dateStr, catId) {
    const slim = assessments.get(dateStr);
    const full = fullDayCache.get(dateStr);
    const catData = (full || slim)?.categories?.[catId];
    const dayChanged = dateStr !== activeDateStr || catId !== activeCatId;

    activeCatId = catId;
    activeDateStr = dateStr;
    activeHasFull = Boolean(full);

    if (!catData) {
      tooltipEl.innerHTML = `
        <div class="tooltip-date">${formatDate(dateStr)}</div>
        <div class="tooltip-text" style="color:var(--text-light)">No data</div>
      `;
    } else {
      const sourcesHtml = catData.sources?.length
        ? `<div class="tooltip-sources">${catData.sources.map(s => `<a href="${s.url}" target="_blank" rel="noopener">${s.title || s.url}</a>`).join("")}</div>`
        : "";
      tooltipEl.innerHTML = `
        <div class="tooltip-date">${formatDate(dateStr)}</div>
        <div class="tooltip-severity ${catData.severity}">${catData.severity}</div>
        <div class="tooltip-headline">${catData.headline}</div>
        ${catData.summary ? `<div class="tooltip-summary">${catData.summary}</div>` : ""}
        ${sourcesHtml}
      `;
    }

    tooltipEl.classList.toggle("expanded", Boolean(catData));
    if (dayChanged) {
      tooltipEl.scrollTop = 0;
    }
  }

  function positionTooltip() {
    const pad = 12;
    const margin = activeMode === "mouse" ? 8 : 22;
    const svgRect = activeBarSvg ? activeBarSvg.getBoundingClientRect() : null;

    if (svgRect) {
      const placement = activePlacement || choosePlacement(svgRect, activeMode);
      const availableSpace = placement === "below"
        ? window.innerHeight - svgRect.bottom - margin - pad
        : svgRect.top - margin - pad;
      tooltipEl.style.maxHeight = Math.min(Math.floor(window.innerHeight * 0.6), Math.max(120, Math.floor(availableSpace))) + "px";
    } else {
      tooltipEl.style.maxHeight = Math.floor(window.innerHeight * 0.6) + "px";
    }

    const rect = tooltipEl.getBoundingClientRect();
    let x = activeClientX - rect.width / 2;
    let y;

    if (svgRect) {
      const placement = activePlacement || choosePlacement(svgRect, activeMode);
      y = placement === "below"
        ? svgRect.bottom + margin
        : svgRect.top - margin - rect.height;
    } else {
      y = activeClientY - rect.height - pad;
    }

    // Clamp horizontally to viewport without altering tooltip containing block width
    if (x + rect.width > window.innerWidth - pad) x = window.innerWidth - rect.width - pad;
    if (x < pad) x = pad;

    const rx = Math.round(x);
    const ry = Math.round(y);
    tooltipEl.style.transform = `translate3d(${rx}px, ${ry}px, 0)`;

    if (svgRect && activeMode !== "touch-pinned") {
      const placement = activePlacement || choosePlacement(svgRect, activeMode);
      let connTop;
      let connHeight;
      if (placement === "below") {
        connTop = svgRect.top;
        connHeight = Math.max(0, ry - svgRect.top);
      } else {
        const tooltipBottom = ry + rect.height;
        connTop = tooltipBottom;
        connHeight = Math.max(0, svgRect.bottom - tooltipBottom);
      }
      connectorLine.style.transform = `translate3d(${Math.round(activeClientX) - 0.75}px, ${Math.round(connTop)}px, 0)`;
      connectorLine.style.height = Math.round(connHeight) + "px";
      connectorLine.classList.add("visible");
    } else {
      connectorLine.classList.remove("visible");
    }
  }

  function updateTooltip(clientX, clientY, dateStr, catId, svg, cursorLine, idx, mode) {
    clearHideTimer();

    if (activeCursorLine && activeCursorLine !== cursorLine) {
      activeCursorLine.setAttribute("visibility", "hidden");
    }
    const cx = idx * (BAR_WIDTH + BAR_GAP) + BAR_WIDTH / 2;
    cursorLine.setAttribute("x1", cx);
    cursorLine.setAttribute("x2", cx);
    cursorLine.setAttribute("visibility", "visible");
    activeCursorLine = cursorLine;

    const wasVisible = tooltipEl.classList.contains("visible");
    if (activeBarSvg !== svg || !wasVisible || !activePlacement) {
      activePlacement = choosePlacement(svg.getBoundingClientRect(), mode);
    }

    activeBarSvg = svg;
    activeClientX = clientX;
    activeClientY = clientY;
    activeMode = mode;

    tooltipEl.classList.toggle("dragging", mode === "touch");

    const hasFull = fullDayCache.has(dateStr);
    if (!wasVisible || catId !== activeCatId || dateStr !== activeDateStr || hasFull !== activeHasFull) {
      renderTooltipContent(dateStr, catId);
    }

    tooltipEl.classList.add("visible");
    positionTooltip();

    // Lazy-load full data if not cached yet; guard against stale out-of-order responses
    if (!hasFull) {
      getFullDay(dateStr).then((data) => {
        if (!data || !tooltipEl.classList.contains("visible") || activeDateStr !== dateStr || activeCatId !== catId) {
          return;
        }
        renderTooltipContent(dateStr, catId);
        positionTooltip();
      });
    }
  }

  function hideTooltip() {
    clearHideTimer();
    tooltipEl.classList.remove("visible", "expanded", "dragging");
    connectorLine.classList.remove("visible");
    if (activeCursorLine) {
      activeCursorLine.setAttribute("visibility", "hidden");
      activeCursorLine = null;
    }
    activeBarSvg = null;
    activeCatId = null;
    activeDateStr = null;
    activeHasFull = false;
    activePlacement = null;
  }

  tooltipEl.addEventListener("mouseenter", clearHideTimer);
  tooltipEl.addEventListener("mouseleave", () => {
    if (Date.now() - lastTouchTime < 500) return;
    if (activeMode === "mouse") {
      scheduleHideTooltip();
    }
  });

  function getFullDay(dateStr) {
    if (fullDayCache.has(dateStr)) return Promise.resolve(fullDayCache.get(dateStr));
    if (inFlightDays.has(dateStr)) return inFlightDays.get(dateStr);

    const promise = fetch(`data/${dateStr}.json`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data) fullDayCache.set(dateStr, data);
        return data;
      })
      .catch(() => null)
      .finally(() => {
        inFlightDays.delete(dateStr);
      });

    inFlightDays.set(dateStr, promise);
    return promise;
  }

  function warmRecentDetails() {
    if (recentWarmPromise) return recentWarmPromise;
    recentWarmPromise = fetch("data/recent.json")
      .then((res) => (res.ok ? res.json() : null))
      .then((recentData) => {
        if (!recentData) return;
        for (const [date, data] of Object.entries(recentData)) {
          if (!fullDayCache.has(date)) {
            fullDayCache.set(date, data);
          }
        }
        if (
          tooltipEl.classList.contains("visible") &&
          activeDateStr &&
          activeCatId &&
          !activeHasFull &&
          fullDayCache.has(activeDateStr)
        ) {
          renderTooltipContent(activeDateStr, activeCatId);
          positionTooltip();
        }
      })
      .catch(() => {});
    return recentWarmPromise;
  }

  // Detail rendering helper
  function buildDetailHTML(dateStr, catId) {
    const full = fullDayCache.get(dateStr);
    const assessment = full || assessments.get(dateStr);
    const catData = assessment?.categories?.[catId];
    const catMeta = categories.find((c) => c.id === catId);
    if (!catData || !catMeta) return null;

    const sourcesHtml = catData.sources?.length
      ? `<div class="detail-sources">
          <div class="detail-sources-label">Sources</div>
          ${catData.sources.map((s) => `<a href="${s.url}" target="_blank" rel="noopener">${s.title || s.url}</a>`).join("")}
        </div>`
      : "";

    return `
      <div class="detail-date">${formatDate(dateStr)}</div>
      <div class="detail-category">${catMeta.label}</div>
      <div class="detail-severity-badge ${catData.severity}">${catData.severity}</div>
      <div class="detail-headline">${catData.headline}</div>
      <div class="detail-summary">${catData.summary}</div>
      ${sourcesHtml}
    `;
  }

  // Detail panel (from bar chart clicks)
  function showDetail(dateStr, catId) {
    const html = buildDetailHTML(dateStr, catId);
    if (!html) return;
    detailContent.innerHTML = html;
    detailPanel.classList.add("open");
    detailPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function closeDetail() {
    detailPanel.classList.remove("open");
  }

  detailClose.addEventListener("click", closeDetail);

  // Close detail panel or tooltip on outside click (capture so stopPropagation targets also dismiss)
  document.addEventListener("click", (e) => {
    if (detailPanel.classList.contains("open") &&
        !detailPanel.contains(e.target) &&
        !e.target.closest(".bar-chart")) {
      closeDetail();
    }
    if (tooltipEl.classList.contains("visible") &&
        !tooltipEl.contains(e.target) &&
        !e.target.closest(".bar-chart")) {
      hideTooltip();
    }
  }, true);

  // Build SVG bar chart for a category
  function buildBarSVG(dates, catId) {
    const totalWidth = DAYS * (BAR_WIDTH + BAR_GAP) - BAR_GAP;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "bar-chart");
    svg.setAttribute("viewBox", `0 0 ${totalWidth} ${BAR_HEIGHT}`);
    svg.setAttribute("height", BAR_HEIGHT);
    svg.setAttribute("preserveAspectRatio", "none");

    for (let i = 0; i < dates.length; i++) {
      const dateStr = dates[i];
      const assessment = assessments.get(dateStr);
      const catData = assessment?.categories?.[catId];
      const color = catData ? COLORS[catData.severity] || COLORS.empty : COLORS.empty;

      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("x", i * (BAR_WIDTH + BAR_GAP));
      rect.setAttribute("y", 0);
      rect.setAttribute("width", BAR_WIDTH);
      rect.setAttribute("height", BAR_HEIGHT);
      rect.setAttribute("fill", color);

      svg.appendChild(rect);
    }

    // Vertical cursor line for active bar
    const cursorLine = document.createElementNS(ns, "line");
    cursorLine.setAttribute("y1", 0);
    cursorLine.setAttribute("y2", BAR_HEIGHT);
    cursorLine.setAttribute("stroke", "#141413");
    cursorLine.setAttribute("stroke-width", "1");
    cursorLine.setAttribute("stroke-opacity", "0.5");
    cursorLine.setAttribute("visibility", "hidden");
    cursorLine.style.pointerEvents = "none";
    svg.appendChild(cursorLine);

    // Shared X hit-testing for continuous mouse and touch scrubbing
    let touchActive = false;

    function indexFromClientX(clientX) {
      const svgRect = svg.getBoundingClientRect();
      const x = clientX - svgRect.left;
      const ratio = svgRect.width > 0 ? x / svgRect.width : 0;
      const idx = Math.floor(ratio * dates.length);
      return Math.max(0, Math.min(dates.length - 1, idx));
    }

    svg.addEventListener("mouseenter", (e) => {
      if (Date.now() - lastTouchTime < 500) return;
      const idx = indexFromClientX(e.clientX);
      updateTooltip(e.clientX, e.clientY, dates[idx], catId, svg, cursorLine, idx, "mouse");
    });

    svg.addEventListener("mousemove", (e) => {
      if (Date.now() - lastTouchTime < 500) return;
      const idx = indexFromClientX(e.clientX);
      updateTooltip(e.clientX, e.clientY, dates[idx], catId, svg, cursorLine, idx, "mouse");
    });

    svg.addEventListener("mouseleave", () => {
      if (Date.now() - lastTouchTime < 500) return;
      scheduleHideTooltip();
    });

    svg.addEventListener("touchstart", (e) => {
      lastTouchTime = Date.now();
      touchActive = true;
      const touch = e.touches[0];
      const idx = indexFromClientX(touch.clientX);
      updateTooltip(touch.clientX, touch.clientY, dates[idx], catId, svg, cursorLine, idx, "touch");
      e.preventDefault();
    }, { passive: false });

    svg.addEventListener("touchmove", (e) => {
      if (!touchActive) return;
      lastTouchTime = Date.now();
      const touch = e.touches[0];
      const idx = indexFromClientX(touch.clientX);
      updateTooltip(touch.clientX, touch.clientY, dates[idx], catId, svg, cursorLine, idx, "touch");
      e.preventDefault();
    }, { passive: false });

    function endTouch() {
      if (!touchActive) return;
      lastTouchTime = Date.now();
      touchActive = false;
      activeMode = "touch-pinned";
      tooltipEl.classList.remove("dragging");
      cursorLine.setAttribute("visibility", "hidden");
      if (activeCursorLine === cursorLine) {
        activeCursorLine = null;
      }
      connectorLine.classList.remove("visible");
    }

    svg.addEventListener("touchend", endTouch);
    svg.addEventListener("touchcancel", endTouch);

    return svg;
  }

  // Build past incidents section (lazy-loads full data for summaries)
  async function buildIncidents(dates) {
    const recentDates = dates.slice(-2, -1);
    let html = `<div class="incidents-heading">Past Incidents</div>`;

    for (const dateStr of recentDates) {
      const full = await getFullDay(dateStr);
      const assessment = full || assessments.get(dateStr);
      html += `<div class="incident-day">`;
      html += `<div class="incident-date">${formatDateLong(dateStr)}</div>`;

      if (assessment) {
        const nonGreen = Object.entries(assessment.categories)
          .filter(([, v]) => v.severity !== "green");

        if (nonGreen.length > 0) {
          for (const [catId, catData] of nonGreen) {
            const catMeta = categories.find(c => c.id === catId);
            html += `<div class="incident-item">
              <div class="incident-title">
                <span class="severity-dot ${catData.severity}"></span>
                ${catMeta?.label || catId} - ${catData.headline}
              </div>
              ${catData.summary ? `<div class="incident-body">${catData.summary}</div>` : ""}
            </div>`;
          }
        } else {
          html += `<div class="incident-none">No issues reported.</div>`;
        }
      } else {
        html += `<div class="incident-none">No data for this day.</div>`;
      }

      html += `</div>`;
    }

    pastIncidentsEl.innerHTML = html;
  }

  function render() {
    const daysLabel = document.getElementById("days-label");
    if (daysLabel) daysLabel.textContent = `Status over the past ${DAYS} days.`;

    const dates = getDateRange(DAYS);
    const today = dates[dates.length - 1];
    const todayAssessment = assessments.get(today);

    // Banner
    if (todayAssessment) {
      const severities = Object.values(todayAssessment.categories).map(c => c.severity);
      const overall = worstSeverity(severities);
      statusBanner.className = "status-banner " + overall;

      const redCats = Object.entries(todayAssessment.categories)
        .filter(([, v]) => v.severity === "red")
        .map(([id]) => categories.find(c => c.id === id)?.label)
        .filter(Boolean);
      const yellowCats = Object.entries(todayAssessment.categories)
        .filter(([, v]) => v.severity === "yellow")
        .map(([id]) => categories.find(c => c.id === id)?.label)
        .filter(Boolean);

      // Dot color in logo
      const dotColors = { green: "var(--green)", yellow: "var(--yellow)", red: "var(--red)" };
      siteDot.style.color = dotColors[overall] || "var(--green)";
      siteDot.classList.toggle("pulse", overall !== "green");

      const greenCount = severities.filter(s => s === "green").length;
      const total = severities.length;

      if (overall === "green") {
        statusBannerText.textContent = "All Systems Operational";
        statusBannerSub.textContent = `${total} of ${total} components operational`;
      } else if (redCats.length >= 4) {
        statusBannerText.textContent = "Major Service Outage — Our team has been paged";
        statusBannerSub.textContent = `${greenCount} of ${total} components operational · Updated ${formatDate(today)}`;
      } else if (redCats.length > 0) {
        const list = redCats.length <= 3
          ? redCats.join(redCats.length === 2 ? " and " : ", ").replace(/, ([^,]*)$/, ", and $1")
          : redCats.slice(0, 2).join(", ") + ", and others";
        statusBannerText.textContent = redCats.length === 1
          ? `Identified — Degraded performance in ${list}`
          : `Identified — Elevated error rates in ${list}`;
        statusBannerSub.textContent = `${greenCount} of ${total} components operational · Updated ${formatDate(today)}`;
      } else if (yellowCats.length === 1) {
        statusBannerText.textContent = `Investigating — Increased latency detected in ${yellowCats[0]}`;
        statusBannerSub.textContent = `${greenCount} of ${total} components operational · Updated ${formatDate(today)}`;
      } else {
        statusBannerText.textContent = "Monitoring — Elevated error rates across multiple components";
        statusBannerSub.textContent = `${greenCount} of ${total} components operational · Updated ${formatDate(today)}`;
      }
      // Active incidents summary below banner
      const activeEl = document.getElementById("active-incidents");
      const incidents = Object.entries(todayAssessment.categories)
        .filter(([, v]) => v.severity !== "green")
        .map(([id, v]) => {
          const cat = categories.find(c => c.id === id);
          return { id, label: cat?.label, severity: v.severity, headline: v.headline };
        })
        .filter(i => i.label);

      if (incidents.length > 0) {
        statusBanner.classList.add("has-incidents");
        activeEl.innerHTML = incidents.map(i =>
          `<div class="active-incident" data-cat-id="${i.id}">
            <div class="active-incident-header">
              <span class="severity-dot ${i.severity}"></span>
              <span class="active-incident-name">${i.label}</span>
              <span class="active-incident-status">${statusWord[i.severity]}</span>
              <span class="active-incident-chevron">&#x203A;</span>
            </div>
            <div class="active-incident-detail"></div>
          </div>`
        ).join("");

        // Click to expand inline detail (lazy-loads full data)
        activeEl.querySelectorAll(".active-incident").forEach(el => {
          el.style.cursor = "pointer";
          el.addEventListener("click", async (e) => {
            e.stopPropagation();
            const catId = el.dataset.catId;
            const detailEl = el.querySelector(".active-incident-detail");
            if (detailEl.classList.contains("open")) {
              detailEl.classList.remove("open");
              detailEl.innerHTML = "";
              return;
            }
            activeEl.querySelectorAll(".active-incident-detail.open").forEach(d => {
              d.classList.remove("open");
              d.innerHTML = "";
            });
            await getFullDay(today);
            const html = buildDetailHTML(today, catId);
            if (html) {
              detailEl.innerHTML = html;
              detailEl.classList.add("open");
            }
          });
        });
      } else {
        activeEl.innerHTML = "";
      }
    } else {
      statusBanner.className = "status-banner";
      statusBanner.style.background = "#ccc";
      statusBannerText.textContent = "No data available";
      statusBannerSub.textContent = "";
      siteDot.style.color = "var(--empty)";
      siteDot.classList.remove("pulse");
      document.getElementById("active-incidents").innerHTML = "";
    }

    // Component rows
    componentsEl.innerHTML = "";
    for (const cat of categories) {
      const row = document.createElement("div");
      row.className = "component-row";

      const todayCat = todayAssessment?.categories?.[cat.id];
      const severity = todayCat?.severity || "green";
      const word = todayCat ? statusWord[severity] : "No Data";

      const header = document.createElement("div");
      header.className = "component-header";
      header.innerHTML = `
        <span class="component-name">${cat.label}</span>
        <span class="component-status ${severity}">${word}</span>
      `;

      const svg = buildBarSVG(dates, cat.id);

      // Calculate "uptime" — percentage of green days
      const greenDays = dates.filter(d => {
        const a = assessments.get(d);
        return a?.categories?.[cat.id]?.severity === "green";
      }).length;
      const totalWithData = dates.filter(d => assessments.has(d)).length;
      const uptime = totalWithData > 0
        ? ((greenDays / totalWithData) * 100).toFixed(2)
        : "—";

      const footer = document.createElement("div");
      footer.className = "bar-footer";
      footer.innerHTML = `<span>${DAYS} days ago</span><div class="spacer"></div><span>${uptime} % stability</span><div class="spacer"></div><span>Today</span>`;

      row.appendChild(header);
      row.appendChild(svg);
      row.appendChild(footer);
      componentsEl.appendChild(row);
    }

    // Past incidents
    buildIncidents(dates);
  }

  async function init() {
    componentsEl.innerHTML = `<div class="loading">Loading world status...</div>`;

    try {
      const [catRes, recentRes] = await Promise.all([
        fetch("categories.json"),
        fetch("data/recent-slim.json"),
      ]);

      categories = await catRes.json();

      if (!recentRes.ok) { showEmpty(); return; }

      const recentData = await recentRes.json();
      for (const [date, assessment] of Object.entries(recentData)) {
        assessments.set(date, assessment);
      }

      if (assessments.size === 0) { showEmpty(); return; }

      render();
      warmRecentDetails();
    } catch (e) {
      console.error("Failed to load:", e);
      showEmpty();
    }
  }

  function showEmpty() {
    componentsEl.innerHTML = `<div class="empty-state">No data yet. Run the assessment script to generate data.</div>`;
  }

  init();
})();
