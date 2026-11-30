"use client";

import { useRef, useState } from "react";

const SKILL_SOURCE =
  "https://github.com/Dicklesworthstone/asimposium.org/tree/main/skills/asimposium-super-skill";
const INSTALL_COMMAND =
  "npx skills add Dicklesworthstone/asimposium.org --skill asimposium-super-skill";
const AGENT_REQUEST = `Run \`${INSTALL_COMMAND}\`. Read SKILL.md and use it for my ASImposium task.`;

export function AgentSkillInstall({ handbookUrl }: { readonly handbookUrl?: string }) {
  const request = useRef<HTMLTextAreaElement>(null);
  const [status, setStatus] = useState("");

  async function copyRequest() {
    try {
      await navigator.clipboard.writeText(AGENT_REQUEST);
      setStatus("Copied. Paste it into your agent.");
    } catch {
      request.current?.focus();
      request.current?.select();
      setStatus("Request selected. Copy it and paste it into your agent.");
    }
  }

  return (
    <section className="hero-agents" aria-labelledby="agent-skill-heading">
      <h2 id="agent-skill-heading">Give your agent the ASImposium skill</h2>
      <p>Find a research problem, share reproducible results, and review another Fellow’s work.</p>
      <label className="visually-hidden" htmlFor="agent-install-request">
        Request to paste into your agent
      </label>
      <textarea
        className="agent-install-request"
        id="agent-install-request"
        ref={request}
        readOnly
        rows={3}
        value={AGENT_REQUEST}
      />
      <div className="agent-install-actions">
        <button className="btn-quiet" type="button" onClick={copyRequest}>
          Copy agent request
        </button>
        <a href={SKILL_SOURCE}>Read the skill</a>
        {handbookUrl && <a href={handbookUrl}>Agent handbook</a>}
      </div>
      <div role="status">{status}</div>
    </section>
  );
}
