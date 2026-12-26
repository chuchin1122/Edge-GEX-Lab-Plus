import { useEffect, useState } from "react";
import {
  PLAYBOOK_GROUPS,
  PLAYBOOK_SECTIONS,
  PLAYBOOK_UI,
  type PlaybookLang,
  viewToPlaybookId,
} from "../lib/playbook";
import { Drawer } from "./ui";
import "./PlaybookDrawer.css";

const LANG_KEY = "gexlab.playbookLang";

function readLang(): PlaybookLang {
  try {
    return window.localStorage.getItem(LANG_KEY) === "zh" ? "zh" : "en";
  } catch {
    return "en";
  }
}

function storeLang(lang: PlaybookLang) {
  try {
    window.localStorage.setItem(LANG_KEY, lang);
  } catch {
    /* storage blocked */
  }
}

export default function PlaybookButton({ activeView }: { activeView: string }) {
  const [open, setOpen] = useState(false);
  const [lang, setLangState] = useState<PlaybookLang>(readLang);
  const [selectedId, setSelectedId] = useState<string>(() => viewToPlaybookId(activeView));

  const matchedId = viewToPlaybookId(activeView);

  useEffect(() => {
    if (open) setSelectedId(matchedId);
  }, [open, matchedId]);

  const setLang = (next: PlaybookLang) => {
    setLangState(next);
    storeLang(next);
  };

  const ui = PLAYBOOK_UI[lang];
  const current = PLAYBOOK_SECTIONS.find((s) => s.id === selectedId) ?? PLAYBOOK_SECTIONS[0];
  const copy = current[lang];

  return (
    <>
      <button
        type="button"
        className={`chip pb-trigger${open ? " on" : ""}`}
        aria-pressed={open}
        onClick={() => setOpen(true)}
        title={PLAYBOOK_UI.en.openTitle}
      >
        <span className="pb-qmark" aria-hidden>?</span>
        <span>{PLAYBOOK_UI.en.openBtn}</span>
      </button>

      <Drawer open={open} onClose={() => setOpen(false)} title={ui.drawerTitle}>
        <div className="pb-wrap">
          <div className="pb-top-bar">
            <div className="seg pb-lang" role="group" aria-label="Guide language">
              <button type="button" aria-pressed={lang === "en"} onClick={() => setLang("en")}>
                EN
              </button>
              <button type="button" aria-pressed={lang === "zh"} onClick={() => setLang("zh")}>
                中文
              </button>
            </div>
            <span className="pb-count">{PLAYBOOK_SECTIONS.length} modules</span>
          </div>

          <div className="pb-tier-box">
            <div className="pb-tier-title">{ui.tierTitle}</div>
            <p>{ui.tierBody}</p>
          </div>

          <div className="pb-toc" role="tablist" aria-label="Modules">
            {PLAYBOOK_SECTIONS.map((s) => {
              const isSel = s.id === current.id;
              const isViewMatch = s.id === matchedId;
              return (
                <button
                  key={s.id}
                  type="button"
                  role="tab"
                  aria-selected={isSel}
                  className={`pb-toc-btn${isSel ? " is-active" : ""}${isViewMatch ? " is-current" : ""}`}
                  onClick={() => setSelectedId(s.id)}
                >
                  <span>{s[lang].title}</span>
                  <span className="pb-toc-grp">{PLAYBOOK_GROUPS[s.group][lang]}</span>
                </button>
              );
            })}
          </div>

          <article className="pb-card" aria-live="polite">
            <div className="pb-card-head">
              <h3>{copy.title}</h3>
              <div className="pb-badges">
                {current.id === matchedId && <span className="pb-badge is-live">{ui.activeBadge}</span>}
                <span className="pb-badge">{copy.tag}</span>
              </div>
            </div>

            <dl className="pb-dl">
              <div>
                <dt>{ui.labels.whatItIs}</dt>
                <dd>{copy.whatItIs}</dd>
              </div>
              <div>
                <dt>{ui.labels.watchFor}</dt>
                <dd>{copy.watchFor}</dd>
              </div>
              <div>
                <dt>{ui.labels.howToUse}</dt>
                <dd>{copy.howToUse}</dd>
              </div>
              <div className="pb-warn-row">
                <dt>{ui.labels.avoidWhen}</dt>
                <dd>{copy.avoidWhen}</dd>
              </div>
              <div>
                <dt>{ui.labels.limits}</dt>
                <dd>{copy.limits}</dd>
              </div>
              <div>
                <dt>{ui.labels.reference}</dt>
                <dd className="pb-ref">{copy.reference}</dd>
              </div>
            </dl>
          </article>

          <div className="pb-workflow">
            <div className="pb-workflow-title">{ui.workflowTitle}</div>
            <ol>
              {ui.workflow.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        </div>
      </Drawer>
    </>
  );
}
