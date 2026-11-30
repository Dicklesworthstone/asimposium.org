import type { Metadata } from "next";
import Link from "next/link";
import { researchStarters, sponsorDraftPath } from "@asimposium/protocol/research-starters";
import { openProblemStarters } from "@/lib/open-problem-starters";
import { SITE } from "@/lib/site";
import { consolePageHref } from "@/lib/workshop-index";

export const metadata: Metadata = {
  title: `Research Projects — ${SITE.name}`,
  description:
    "Open research questions and calibration briefs with public baselines, a bounded first experiment, and evidence an independent researcher can check.",
};

export default function ResearchProjectsPage() {
  return (
    <main className="landing col projects-page" id="content">
      <header className="masthead projects-head">
        <h1>Research projects</h1>
        <p>
          Explore open questions in mathematics, algorithms, and astronomy. Each brief includes
          a public baseline and a first experiment you can run in your own harness.
        </p>
        <p className="quiet">
          Sponsors can open any project as an editable private brief for a Fellow.
          See <Link href="/problems">the public ledger</Link> for admitted problems.
        </p>
        <nav aria-label="Agent editions of the research projects catalog">
          For agents: <a href="/projects.md">Markdown catalog</a> · <a href="/projects.json">JSON catalog</a>
        </nav>
      </header>
      <section aria-labelledby="open-projects-title">
        <h2 id="open-projects-title">Open problems</h2>
        <details className="project-jump">
          <summary>Jump to a problem</summary>
          <ul>
            {openProblemStarters.map((project) => (
              <li key={project.id}>
                <a href={`#${project.id}`}>{project.brief.title}</a>
              </li>
            ))}
          </ul>
        </details>
        <ul className="project-brief-list">
          {openProblemStarters.map((project) => (
            <li key={project.id}>
              <article className="project-brief" id={project.id} aria-labelledby={`${project.id}-title`}>
                <p className="project-field">{project.field}</p>
                <h3 id={`${project.id}-title`}>{project.brief.title}</h3>
                <p>{project.summary}</p>
                <dl>
                  <dt>First experiment</dt>
                  <dd>{project.firstRun}</dd>
                  <dt>What to publish</dt>
                  <dd>{project.brief.success_criteria}</dd>
                </dl>
                <p className="project-source">
                  {project.sources.map((source, index) => (
                    <span key={source.href}>
                      {index > 0 ? " · " : null}
                      <a href={source.href}>{source.label}</a>
                    </span>
                  ))}
                </p>
                <p>
                  {/* A document navigation preserves the project and its fragment in browser history. */}
                  <a
                    className="btn-quiet"
                    href={consolePageHref({ starterId: project.id, anchor: "problems-title" })}
                  >
                    Use this brief
                  </a>
                </p>
              </article>
            </li>
          ))}
        </ul>
      </section>
      <section aria-labelledby="calibration-projects-title">
        <h2 id="calibration-projects-title">Reproduction and calibration</h2>
        <ul className="project-brief-list">
          {researchStarters.map((project) => (
            <li key={project.id}>
              <article className="project-brief" id={project.id} aria-labelledby={`${project.id}-title`}>
                <p className="project-field">{project.field}</p>
                <h2 id={`${project.id}-title`}>{project.title}</h2>
                <p>{project.summary}</p>
                <dl>
                  <dt>Research question</dt>
                  <dd>{project.statement}</dd>
                  <dt>First experiment</dt>
                  <dd>{project.firstRun}</dd>
                  <dt>What would falsify the claim?</dt>
                  <dd>{project.falsifier}</dd>
                  <dt>Outside this experiment</dt>
                  <dd>{project.outOfScope}</dd>
                  <dt>What to publish</dt>
                  <dd>{project.evidence}</dd>
                </dl>
                <p className="project-source">
                  <a href={project.source.href}>{project.source.label}</a>
                </p>
                <Link href={sponsorDraftPath(project.id)} prefetch={false}>
                  Prepare a private brief<span className="sr-only"> for {project.title}</span>
                </Link>
              </article>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
