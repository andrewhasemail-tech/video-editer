import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  PROVIDERS,
  type ChatMessage,
  type Proposal,
  type ProviderId,
} from "../../../shared/agent";
import { useProject } from "../store";

type Tab = "chat" | "suggestions" | "activity" | "settings";
const errText = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).replace(
    /^Error invoking remote method '[^']+': (Error: )?/,
    "",
  );
const time = (iso: string): string =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** The agent: chat with the built-in agent, review suggestions from any agent, see what agents did, and settings. */
export function AgentPanel(_: IDockviewPanelProps): ReactNode {
  const { agent, agentSettings } = useProject();
  const pending = agent.proposals.filter((p) => p.status === "pending").length;
  const [tab, setTab] = useState<Tab>("chat");
  const needsSetup =
    agentSettings &&
    PROVIDERS[agentSettings.provider].needsKey &&
    !agentSettings.hasKey[agentSettings.provider];
  return (
    <div className="panel agent">
      <div className="tabs">
        {(["chat", "suggestions", "activity", "settings"] as Tab[]).map((t) => (
          <button
            key={t}
            className={`tab ${tab === t ? "on" : ""}`}
            onClick={() => setTab(t)}
          >
            {t === "chat"
              ? "Chat"
              : t === "suggestions"
                ? "Suggestions"
                : t === "activity"
                  ? "Activity"
                  : "Settings"}
            {t === "suggestions" && pending > 0 && (
              <span className="badge">{pending}</span>
            )}
            {t === "settings" && needsSetup && <span className="badge">!</span>}
          </button>
        ))}
      </div>
      {tab === "chat" && (
        <Chat
          openSettings={() => setTab("settings")}
          openSuggestions={() => setTab("suggestions")}
        />
      )}
      {tab === "suggestions" && <Suggestions />}
      {tab === "activity" && <Activity />}
      {tab === "settings" && <Settings />}
    </div>
  );
}

function Chat({
  openSettings,
  openSuggestions,
}: {
  openSettings(): void;
  openSuggestions(): void;
}): ReactNode {
  const { root, agent, agentSettings, agentError } = useProject();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const pending = agent.proposals.filter((p) => p.status === "pending").length;
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [agent.messages.length, agent.busy]);

  const send = async (): Promise<void> => {
    const t = text.trim();
    if (!t || agent.busy) return;
    setError(null);
    setText("");
    try {
      await window.storyframe.agentSend(root, t);
    } catch (e) {
      setError(errText(e));
      setText(t);
    }
  };
  const p = agentSettings?.provider;
  const ready =
    agentSettings && p && (!PROVIDERS[p].needsKey || agentSettings.hasKey[p]);
  const model =
    agentSettings && p
      ? agentSettings.models[p] || PROVIDERS[p].defaultModel
      : "";

  return (
    <>
      <div className="chat">
        {!agent.messages.length && (
          <div className="chat-hello muted">
            <p>
              Ask the agent to break the scene into shots, frame a shot, build a
              set from a reference picture, or tighten the writing. It suggests;
              you accept.
            </p>
            {!ready && (
              <p>
                First{" "}
                <button className="link" onClick={openSettings}>
                  choose a provider and add a key
                </button>
                , or connect an outside agent over MCP.
              </p>
            )}
          </div>
        )}
        {agent.messages.map((m, i) => (
          <Message key={i} m={m} />
        ))}
        {agent.busy && <p className="muted small">Working…</p>}
        <div ref={end} />
      </div>
      {(error || agentError) && (
        <p className="error small pad">{error || agentError}</p>
      )}
      {pending > 0 && (
        <button className="btn small pending-note" onClick={openSuggestions}>
          {pending} suggestion{pending > 1 ? "s" : ""} waiting for you
        </button>
      )}
      <div className="composer">
        <textarea
          value={text}
          placeholder={
            ready
              ? `Message ${model || "the agent"}…`
              : "Set up a provider in Settings first"
          }
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          rows={3}
        />
        <div className="composer-bar">
          <button
            className="btn small"
            onClick={() => void window.storyframe.agentNewChat()}
            disabled={agent.busy}
          >
            New chat
          </button>
          <span className="spacer" />
          {agent.busy ? (
            <button
              className="btn small danger"
              onClick={() => void window.storyframe.agentStop()}
            >
              Stop
            </button>
          ) : (
            <button
              className="btn small primary"
              onClick={() => void send()}
              disabled={!text.trim() || !ready}
            >
              Send
            </button>
          )}
        </div>
      </div>
    </>
  );
}

function Message({ m }: { m: ChatMessage }): ReactNode {
  return (
    <div className={`msg ${m.role}`}>
      {m.parts.map((part, i) =>
        part.type === "text" ? (
          <p key={i} className="msg-text">
            {part.text}
          </p>
        ) : part.type === "tool" ? (
          <p key={i} className={`msg-tool small ${part.ok ? "" : "bad"}`}>
            {part.ok ? "⚙" : "⚠"} {part.name}
            {part.summary ? `: ${part.summary}` : ""}
          </p>
        ) : (
          <img key={i} className="msg-img" src={part.url} alt="" />
        ),
      )}
    </div>
  );
}

function describe(p: Proposal): ReactNode {
  switch (p.kind) {
    case "shots":
      return (
        <>
          <b>
            Add {p.shots.length} shot{p.shots.length === 1 ? "" : "s"}
          </b>
          <ol className="prop-list small">
            {p.shots.map((s, i) => (
              <li key={i}>
                {[
                  s.type,
                  s.lens && `${s.lens} mm`,
                  s.move,
                  s.length && `${s.length}s`,
                ]
                  .filter(Boolean)
                  .join(" · ")}{" "}
                {s.description ? `: ${s.description}` : ""}
              </li>
            ))}
          </ol>
        </>
      );
    case "camera":
      return (
        <b>
          Set the camera for shot {p.label} (
          {p.camera.end ? "a move" : "a still frame"}, {p.camera.start.lens} mm)
        </b>
      );
    case "environment":
      return (
        <>
          <b>Build a set with {p.set.objects.length} objects</b>
          <p className="small">{p.summary}</p>
        </>
      );
    case "edit":
      return (
        <>
          <b>Edit the text</b>
          <p className="small muted">{p.reason}</p>
          <p className="diff small">
            <del>{p.find}</del>
            <ins>{p.replace}</ins>
          </p>
        </>
      );
  }
}

function Suggestions(): ReactNode {
  const { agent, resolveProposal } = useProject();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = [...agent.proposals].reverse();
  if (!list.length)
    return (
      <div className="empty pad">
        <p className="muted">
          Suggestions from any agent show up here for you to accept or reject.
        </p>
      </div>
    );
  const act = async (p: Proposal, v: "accept" | "reject"): Promise<void> => {
    setBusy(p.id);
    setError(null);
    try {
      await resolveProposal(p, v);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="props">
      {error && <p className="error small">{error}</p>}
      {list.map((p) => (
        <div key={p.id} className={`prop ${p.status}`}>
          <div className="prop-head small muted">
            <span>{p.sceneTitle}</span>
            <span>
              {p.source} · {time(p.at)}
            </span>
          </div>
          {describe(p)}
          {p.status === "pending" ? (
            <div className="prop-actions">
              <button
                className="btn small primary"
                disabled={busy === p.id}
                onClick={() => void act(p, "accept")}
              >
                Accept
              </button>
              <button
                className="btn small"
                disabled={busy === p.id}
                onClick={() => void act(p, "reject")}
              >
                Reject
              </button>
            </div>
          ) : (
            <p className={`small status-${p.status}`}>
              {p.status === "accepted"
                ? "Accepted"
                : p.status === "rejected"
                  ? "Rejected"
                  : `Failed: ${p.error ?? ""}`}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

function Activity(): ReactNode {
  const { agent } = useProject();
  if (!agent.activity.length)
    return (
      <div className="empty pad">
        <p className="muted">Every tool call an agent makes is listed here.</p>
      </div>
    );
  return (
    <ul className="activity small">
      {[...agent.activity].reverse().map((a, i) => (
        <li key={i} className={a.ok ? "" : "bad"}>
          <span className="muted">{time(a.at)}</span> <b>{a.source}</b> {a.tool}
          : {a.summary}
        </li>
      ))}
    </ul>
  );
}

function Settings(): ReactNode {
  const { agentSettings: s, setAgentSettings } = useProject();
  const [key, setKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(false);
  if (!s)
    return (
      <div className="empty pad">
        <p className="muted">Loading…</p>
      </div>
    );
  const p = s.provider;
  const info = PROVIDERS[p];
  const model = s.models[p] ?? info.defaultModel;

  const update = async (
    patch: Parameters<typeof window.storyframe.agentUpdateSettings>[0],
  ): Promise<void> => {
    setError(null);
    try {
      setAgentSettings(await window.storyframe.agentUpdateSettings(patch));
    } catch (e) {
      setError(errText(e));
    }
  };
  const saveKey = async (value: string | null): Promise<void> => {
    setError(null);
    try {
      await window.storyframe.agentSetKey(p, value);
      setKey("");
      setAgentSettings(await window.storyframe.agentSettings());
      setNote(
        value ? "Key saved, encrypted on this computer." : "Key removed.",
      );
    } catch (e) {
      setError(errText(e));
    }
  };
  const loadModels = async (): Promise<void> => {
    setError(null);
    setNote(null);
    try {
      const list = await window.storyframe.agentModels(p);
      setModels(list);
      setNote(
        list.length
          ? `${list.length} models found.`
          : "The provider listed no models.",
      );
    } catch (e) {
      setError(errText(e));
    }
  };
  const url = `http://127.0.0.1:${s.mcpPort}/mcp`;
  const token = showToken ? s.mcpToken : "•".repeat(12);
  const claudeCode = `claude mcp add --transport http storyframe ${url} --header "Authorization: Bearer ${s.mcpToken}"`;
  const desktop = JSON.stringify(
    {
      mcpServers: {
        storyframe: {
          command: "npx",
          args: [
            "-y",
            "mcp-remote",
            url,
            "--header",
            `Authorization: Bearer ${s.mcpToken}`,
          ],
        },
      },
    },
    null,
    2,
  );

  return (
    <div className="agent-settings">
      {error && <p className="error small">{error}</p>}
      {note && <p className="small muted">{note}</p>}
      <h4>Built-in agent</h4>
      <label className="field">
        <span>Provider</span>
        <select
          value={p}
          onChange={(e) => {
            setModels([]);
            setNote(null);
            void update({ provider: e.target.value as ProviderId });
          }}
        >
          {(Object.keys(PROVIDERS) as ProviderId[]).map((id) => (
            <option key={id} value={id}>
              {PROVIDERS[id].label}
            </option>
          ))}
        </select>
      </label>
      {p === "local" && (
        <label className="field">
          <span>Server URL</span>
          <input
            defaultValue={s.localURL}
            key={s.localURL}
            onBlur={(e) =>
              e.target.value !== s.localURL &&
              void update({ localURL: e.target.value.trim() })
            }
          />
        </label>
      )}
      <label className="field">
        <span>Model</span>
        <span className="row">
          <input
            list="agent-models"
            defaultValue={model}
            key={`${p}:${model}`}
            placeholder={
              p === "local"
                ? "e.g. qwen3"
                : p === "claudecode"
                  ? "default, opus, sonnet or a model id"
                  : "Pick or type a model id"
            }
            onBlur={(e) =>
              e.target.value.trim() !== model &&
              void update({
                models: { ...s.models, [p]: e.target.value.trim() },
              })
            }
          />
          <button
            className="btn small"
            onClick={() => void loadModels()}
            disabled={info.needsKey && !s.hasKey[p]}
          >
            List models
          </button>
        </span>
        <datalist id="agent-models">
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </label>
      {p === "claudecode" ? (
        <ClaudeSignIn />
      ) : (
        <label className="field">
          <span>API key {p === "local" && "(optional)"}</span>
          <span className="row">
            <input
              type="password"
              value={key}
              autoComplete="off"
              placeholder={
                s.hasKey[p]
                  ? "Saved. Type a new one to replace it"
                  : "Paste your key"
              }
              onChange={(e) => setKey(e.target.value)}
            />
            <button
              className="btn small primary"
              disabled={!key.trim()}
              onClick={() => void saveKey(key.trim())}
            >
              Save
            </button>
            {s.hasKey[p] && (
              <button className="btn small" onClick={() => void saveKey(null)}>
                Remove
              </button>
            )}
          </span>
        </label>
      )}
      <label className="check">
        <input
          type="checkbox"
          checked={s.autoApplyBlender}
          onChange={(e) => void update({ autoApplyBlender: e.target.checked })}
        />
        Apply camera and set changes without asking (script and shot-list
        changes always ask)
      </label>

      <h4>Outside agents (MCP)</h4>
      <p className="small muted">
        Claude Code, Claude Desktop, Cursor, Gemini CLI, Codex and other MCP
        clients can use the same tools through this local server. Only programs
        on this computer that have the token can connect.
      </p>
      <label className="check">
        <input
          type="checkbox"
          checked={s.mcpEnabled}
          onChange={(e) => void update({ mcpEnabled: e.target.checked })}
        />
        Run the MCP server{" "}
        {s.mcpEnabled &&
          (s.mcpRunning ? (
            <span className="ok">· running</span>
          ) : (
            <span className="bad">· not running</span>
          ))}
      </label>
      {s.mcpError && <p className="error small">{s.mcpError}</p>}
      {s.mcpEnabled && (
        <>
          <label className="field">
            <span>Address</span>
            <span className="row">
              <code className="grow">{url}</code>
              <input
                type="number"
                className="port"
                defaultValue={s.mcpPort}
                key={s.mcpPort}
                min={1024}
                max={65535}
                onBlur={(e) =>
                  Number(e.target.value) !== s.mcpPort &&
                  void update({ mcpPort: Number(e.target.value) })
                }
              />
            </span>
          </label>
          <label className="field">
            <span>Token</span>
            <span className="row">
              <code className="grow">{token}</code>
              <button
                className="btn small"
                onClick={() => setShowToken((v) => !v)}
              >
                {showToken ? "Hide" : "Show"}
              </button>
              <button
                className="btn small"
                onClick={() => void navigator.clipboard.writeText(s.mcpToken)}
              >
                Copy
              </button>
              <button
                className="btn small"
                onClick={() => void update({ newToken: true })}
                title="Agents using the old token stop working"
              >
                New token
              </button>
            </span>
          </label>
          <Snippet title="Claude Code" text={claudeCode} />
          <Snippet
            title="Claude Desktop, Cursor and others (config JSON)"
            text={desktop}
          />
        </>
      )}
    </div>
  );
}

function Snippet({ title, text }: { title: string; text: string }): ReactNode {
  const [copied, setCopied] = useState(false);
  return (
    <div className="snippet">
      <div className="snippet-head small">
        <span>{title}</span>
        <button
          className="btn small"
          onClick={() => {
            void navigator.clipboard.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="small">
        {text.replace(/Bearer [A-Za-z0-9_-]+/g, "Bearer ••••")}
      </pre>
    </div>
  );
}

/** Claude through the Claude Code program on this computer: shows whether it is installed and signed in. */
function ClaudeSignIn(): ReactNode {
  const [st, setSt] = useState<{
    status: "missing" | "signed_out" | "ready";
    detail: string;
  } | null>(null);
  const [waiting, setWaiting] = useState(false);
  const check = async (): Promise<void> =>
    setSt(await window.storyframe.claudeStatus());
  useEffect(() => {
    void check();
  }, []);
  // After "Sign in", look again every two seconds until it is done (up to five minutes).
  useEffect(() => {
    if (!waiting) return;
    let n = 0;
    const t = window.setInterval(async () => {
      const s = await window.storyframe.claudeStatus();
      setSt(s);
      if (s.status === "ready" || ++n > 150) setWaiting(false);
    }, 2000);
    return () => window.clearInterval(t);
  }, [waiting]);
  return (
    <div className="field">
      <span>Claude sign-in</span>
      <p className="small muted claude-note">
        Uses the Claude Code program on this computer and your own claude.ai
        plan. No API key. Claude can use only Storyframe&apos;s tools here, not
        your files or the web.
      </p>
      <span className="row">
        {!st ? (
          <span className="small muted">Checking…</span>
        ) : st.status === "ready" ? (
          <span className="small ok">✓ {st.detail}</span>
        ) : st.status === "missing" ? (
          <span className="small bad">
            Claude Code is not installed. Install it from
            claude.com/claude-code, then check again.
          </span>
        ) : (
          <>
            <span className="small bad">
              {waiting
                ? "Finish signing in in the window that opened…"
                : "Not signed in"}
            </span>
            <button
              className="btn small primary"
              onClick={() => {
                void window.storyframe.claudeLogin();
                setWaiting(true);
              }}
            >
              Sign in
            </button>
          </>
        )}
        <span className="spacer" />
        <button className="btn small" onClick={() => void check()}>
          Check again
        </button>
      </span>
    </div>
  );
}
