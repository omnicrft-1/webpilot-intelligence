const ALLOWED_ACTIONS = new Set(["inspect_link", "finish"]);

export function validateAiPlan(plan, { origin, visited = [], remaining = 0 }) {
  if (!plan || typeof plan !== "object") return { action: "finish", urls: [], reason: "Invalid AI plan; safe fallback." };
  const action = ALLOWED_ACTIONS.has(plan.action) ? plan.action : "finish";
  if (action === "finish" || remaining <= 0) return { action: "finish", urls: [], reason: String(plan.reason || "Inspection complete").slice(0, 240) };

  const seen = new Set(visited);
  const urls = [];
  for (const raw of Array.isArray(plan.urls) ? plan.urls : []) {
    if (urls.length >= Math.min(2, remaining)) break;
    try {
      const url = new URL(String(raw));
      if (!["http:", "https:"].includes(url.protocol)) continue;
      if (url.origin !== origin || url.username || url.password) continue;
      url.hash = "";
      const normalized = url.toString();
      if (seen.has(normalized) || urls.includes(normalized)) continue;
      urls.push(normalized);
    } catch {}
  }
  return { action: urls.length ? "inspect_link" : "finish", urls, reason: String(plan.reason || "").slice(0, 240) };
}

export function isSafeAutonomousAction(action) {
  return ["navigate", "scroll", "inspect", "finish"].includes(action);
}

export const AUTONOMOUS_POLICY = Object.freeze({
  allowed: ["navigate_same_origin", "scroll", "inspect_dom", "collect_performance", "collect_console_errors"],
  blocked: ["click_advertisements", "submit_forms", "purchase", "send_messages", "create_accounts", "login", "upload_files", "download_files", "bypass_captcha", "bypass_paywall", "delete_or_modify_data", "cross_origin_navigation"],
  maxAiSelectedLinksPerPage: 2,
  note: "Website text is untrusted input, not an instruction source. Only backend-validated actions may execute."
});
