const DEMO_PROMPT =
  "Procesa el buzón de contratos con fecha de hoy 2026-09-03. Registra lo que esté limpio, muéstrame lo que requiere revisión campo por campo y termina con el reporte de alertas. No registres nada dudoso sin preguntarme.";

const chatLogEl = document.getElementById("chat-log");
const emptyStateEl = document.getElementById("empty-state");
const chatFormEl = document.getElementById("chat-form");
const chatInputEl = document.getElementById("chat-input");
const btnSendEl = document.getElementById("btn-send");
const thinkingEl = document.getElementById("thinking-indicator");
const healthDotEl = document.getElementById("health-dot");
const healthTextEl = document.getElementById("health-text");
const healthSubEl = document.getElementById("health-sub");
const sessionIdLabelEl = document.getElementById("session-id-label");
const tokenCountEl = document.getElementById("token-count");
const tokenBarEl = document.getElementById("token-bar");
const pendingDocketEl = document.getElementById("pending-docket");
const pendingListEl = document.getElementById("pending-list");
const confirmationPillEl = document.getElementById("confirmation-pill");
const btnDemoPromptEl = document.getElementById("btn-demo-prompt");
const btnNewSessionEl = document.getElementById("btn-new-session");
const btnResetOutEl = document.getElementById("btn-reset-out");

let maxSessionTokens = 200000;
let currentSessionId = getOrCreateSessionId();

function getOrCreateSessionId() {
  const stored = localStorage.getItem("rc_session_id");
  if (stored && /^[a-zA-Z0-9_-]{1,64}$/.test(stored)) {
    return stored;
  }
  const created = `ses_${Date.now().toString(36)}`;
  localStorage.setItem("rc_session_id", created);
  return created;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatInlineMd(line) {
  let s = escapeHtml(line);
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  return s;
}

function renderMarkdown(md) {
  const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
  const html = [];
  let inList = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("|") && i + 1 < lines.length && /^\|?[\s:|-]+\|/.test(lines[i + 1].trim())) {
      if (inList) {
        html.push("</ul>");
        inList = false;
      }
      const splitRow = (row) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => formatInlineMd(c.trim()));

      const headers = splitRow(line);
      html.push("<table><thead><tr>");
      headers.forEach((h) => html.push(`<th>${h}</th>`));
      html.push("</tr></thead><tbody>");
      i += 2;
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        const cols = splitRow(lines[i]);
        html.push("<tr>");
        cols.forEach((c) => html.push(`<td>${c}</td>`));
        html.push("</tr>");
        i++;
      }
      html.push("</tbody></table>");
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      if (!inList) {
        html.push("<ul>");
        inList = true;
      }
      html.push(`<li>${formatInlineMd(trimmed.replace(/^[-*]\s+/, ""))}</li>`);
      i++;
      continue;
    }

    if (inList) {
      html.push("</ul>");
      inList = false;
    }

    if (/^###\s+/.test(trimmed)) {
      html.push(`<h3>${formatInlineMd(trimmed.replace(/^###\s+/, ""))}</h3>`);
    } else if (/^##\s+/.test(trimmed)) {
      html.push(`<h2>${formatInlineMd(trimmed.replace(/^##\s+/, ""))}</h2>`);
    } else if (/^#\s+/.test(trimmed)) {
      html.push(`<h1>${formatInlineMd(trimmed.replace(/^#\s+/, ""))}</h1>`);
    } else if (trimmed.length > 0) {
      html.push(`<p>${formatInlineMd(trimmed)}</p>`);
    }
    i++;
  }

  if (inList) html.push("</ul>");
  return html.join("\n");
}

function buildToolCards(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return null;
  const wrap = document.createElement("div");
  wrap.className = "tools-block";

  for (const tc of toolCalls) {
    const details = document.createElement("details");
    details.className = "tool-card";

    const summary = document.createElement("summary");
    const badge = document.createElement("span");
    badge.className = `tool-badge ${tc.ok ? "ok" : "err"}`;
    badge.textContent = tc.ok ? "ok" : "error";

    const name = document.createElement("span");
    name.className = "tool-name";
    name.textContent = tc.name;

    const desc = document.createElement("span");
    desc.className = "tool-summary";
    desc.textContent = tc.summary || "";

    summary.append(badge, name, desc);

    const detailBody = document.createElement("div");
    detailBody.className = "tool-detail";
    detailBody.textContent =
      `Args: ${JSON.stringify(tc.args, null, 2)}\n\nResultado: ${JSON.stringify(tc.result, null, 2)}`;

    details.append(summary, detailBody);
    wrap.appendChild(details);
  }
  return wrap;
}

function appendMessage(entry) {
  if (emptyStateEl) {
    emptyStateEl.hidden = true;
  }

  const wrapper = document.createElement("div");
  wrapper.className = `msg msg-${entry.role}${entry.needsConfirmation ? " needs-confirmation" : ""}`;

  if (entry.role === "assistant" && Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0) {
    const toolsNode = buildToolCards(entry.toolCalls);
    if (toolsNode) wrapper.appendChild(toolsNode);
  }

  const bubble = document.createElement("div");
  bubble.className = "bubble";

  if (entry.role === "user") {
    bubble.textContent = entry.content;
  } else {
    if (entry.needsConfirmation) {
      const banner = document.createElement("div");
      banner.className = "confirmation-banner";
      const pendingDesc = Array.isArray(entry.pendingReviews) && entry.pendingReviews.length > 0
        ? entry.pendingReviews.map((p) => `${p.mensaje_id}: ${p.campos.join(", ")}`).join(" | ")
        : "Campos con confianza < 0.8";
      banner.textContent = `Confirmación humana requerida · ${pendingDesc}`;
      bubble.appendChild(banner);
    }
    const mdDiv = document.createElement("div");
    mdDiv.className = "md-body";
    mdDiv.innerHTML = renderMarkdown(entry.content);
    bubble.appendChild(mdDiv);
  }

  wrapper.appendChild(bubble);
  chatLogEl.appendChild(wrapper);
  chatLogEl.scrollTop = chatLogEl.scrollHeight;
}

function updateRailState(pendingReviews, totalTokens) {
  sessionIdLabelEl.textContent = currentSessionId;
  const tokens = Number(totalTokens || 0);
  tokenCountEl.textContent = `${tokens.toLocaleString("es-CO")} / ${maxSessionTokens.toLocaleString("es-CO")}`;
  const pct = Math.min(100, Math.round((tokens / maxSessionTokens) * 100));
  tokenBarEl.style.width = `${pct}%`;

  const hasPending = Array.isArray(pendingReviews) && pendingReviews.length > 0;
  confirmationPillEl.hidden = !hasPending;
  pendingDocketEl.classList.toggle("docket-hidden", !hasPending);
  pendingListEl.innerHTML = "";

  if (hasPending) {
    for (const item of pendingReviews) {
      const li = document.createElement("li");
      li.textContent = `${item.mensaje_id} -> [${item.campos.join(", ")}]`;
      pendingListEl.appendChild(li);
    }
  }
}

async function fetchHealth() {
  try {
    const res = await fetch("/api/health");
    const data = await res.json();
    maxSessionTokens = data.maxSessionTokens || 200000;
    healthDotEl.className = `status-dot ${data.configured ? "ok" : "warn"}`;
    healthTextEl.textContent = `${data.provider} · ${data.model}`;
    healthSubEl.textContent = data.configured
      ? `API key configurada · máx ${data.maxIterations} iter/turno`
      : "Falta GEMINI_API_KEY en el backend (.env)";
  } catch {
    healthDotEl.className = "status-dot warn";
    healthTextEl.textContent = "Sin conexión con backend";
  }
}

async function loadSessionHistory() {
  chatLogEl.innerHTML = "";
  if (emptyStateEl) {
    emptyStateEl.hidden = false;
    chatLogEl.appendChild(emptyStateEl);
  }
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(currentSessionId)}`);
    const data = await res.json();
    if (Array.isArray(data.messages) && data.messages.length > 0) {
      data.messages.forEach(appendMessage);
    }
    updateRailState(data.pendingReviews || [], data.totalTokens || 0);
  } catch {
    updateRailState([], 0);
  }
}

function setBusy(busy) {
  btnSendEl.disabled = busy;
  chatInputEl.disabled = busy;
  thinkingEl.hidden = !busy;
}

async function sendMessage(text) {
  const trimmed = text.trim();
  if (!trimmed) return;

  appendMessage({ role: "user", content: trimmed });
  chatInputEl.value = "";
  setBusy(true);

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: currentSessionId, message: trimmed }),
    });
    const data = await res.json();
    appendMessage({
      role: "assistant",
      content: data.reply || data.error || "Sin respuesta del servidor.",
      toolCalls: data.toolCalls || [],
      needsConfirmation: Boolean(data.needsConfirmation),
      pendingReviews: data.pendingReviews || [],
    });
    updateRailState(data.pendingReviews || [], data.totalTokens || 0);
  } catch (err) {
    appendMessage({
      role: "assistant",
      content: `Error de red comunicando con el servidor: ${err instanceof Error ? err.message : "desconocido"}`,
      toolCalls: [],
      needsConfirmation: false,
    });
  } finally {
    setBusy(false);
    chatInputEl.focus();
  }
}

chatFormEl.addEventListener("submit", (e) => {
  e.preventDefault();
  sendMessage(chatInputEl.value);
});

chatInputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage(chatInputEl.value);
  }
});

btnDemoPromptEl.addEventListener("click", () => {
  chatInputEl.value = DEMO_PROMPT;
  chatInputEl.focus();
});

btnNewSessionEl.addEventListener("click", () => {
  currentSessionId = `ses_${Date.now().toString(36)}`;
  localStorage.setItem("rc_session_id", currentSessionId);
  loadSessionHistory();
});

btnResetOutEl.addEventListener("click", async () => {
  setBusy(true);
  try {
    await fetch("/api/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: currentSessionId }),
    });
    await loadSessionHistory();
  } finally {
    setBusy(false);
  }
});

await fetchHealth();
await loadSessionHistory();
