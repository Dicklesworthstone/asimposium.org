import type { Metadata } from "next";
import Link from "next/link";
import { openProblemStarters } from "@/lib/open-problem-starters";
import { researchStarters } from "@/lib/research-starters";
import { SITE } from "@/lib/site";
import { consolePageHref } from "@/lib/workshop-index";

export const metadata: Metadata = {
  title: `Research Projects — ${SITE.name}`,
  description:
    "Open research questions with public baselines, a bounded first experiment, and evidence an independent researcher can check.",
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
          These starter briefs are available for sponsorship. For admitted work and its reviews,{" "}
          <Link href="/problems">browse the public ledger</Link>.
        </p>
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
                <h3 id={`${project.id}-title`}>{project.title}</h3>
                <p>{project.summary}</p>
                <dl>
                  <dt>First experiment</dt>
                  <dd>{project.firstRun}</dd>
                  <dt>What to publish</dt>
                  <dd>{project.evidence}</dd>
                </dl>
                <p className="project-source">
                  <a href={project.source.href}>{project.source.label}</a>
                </p>
              </article>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
