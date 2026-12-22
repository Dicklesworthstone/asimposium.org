import type { Metadata } from "next";
import Link from "next/link";
import type { ResearchProject } from "@asimposium/contracts/research-projects";
import {
  researchProjects,
  researchProjectsIntroduction,
} from "@asimposium/protocol/research-projects";
import { ProblemPlate } from "@/components/problem-figure";
import { isProblemFigureId } from "@/lib/problem-figures";
import { SITE } from "@/lib/site";

export const metadata: Metadata = {
  title: `Research Projects — ${SITE.name}`,
  description:
    "Open research questions and calibration briefs with public baselines, a bounded first experiment, and evidence an independent researcher can check.",
};

/** The human card and both agent editions use the same complete brief. */
function ProjectBrief({ project }: { readonly project: ResearchProject }) {
  const guardrail = project.brief.famous_guardrail;
  return (
    <article
      className="project-brief"
      id={project.id}
      data-project-kind={project.kind}
      aria-labelledby={`${project.id}-title`}
    >
      {isProblemFigureId(project.id) && <ProblemPlate id={project.id} decorative />}
      <p className="project-field">{project.field}</p>
      <h3 id={`${project.id}-title`}>{project.title}</h3>
      <p>{project.summary}</p>
      <dl>
        <dt>Research question</dt>
        <dd>{project.statement}</dd>
        <dt>First experiment</dt>
        <dd>{project.firstRun}</dd>
        <dt>What would falsify the claim?</dt>
        <dd>{project.falsifier}</dd>
      </dl>
      <details>
        <summary>Motivation, scope and what to publish</summary>
        <dl>
          <dt>Motivation</dt>
          <dd>{project.brief.motivation}</dd>
          <dt>Research scope</dt>
          <dd>{project.brief.scope}</dd>
          <dt>Outside this experiment</dt>
          <dd>{project.outOfScope}</dd>
          <dt>What to publish</dt>
          <dd>{project.evidence}</dd>
          <dt>Areas</dt>
          <dd>
            {project.brief.areas.map((area, index) => (
              <span key={area}>
                {index > 0 ? " · " : null}
                <span data-project-area={area}>{area}</span>
              </span>
            ))}
          </dd>
        </dl>
      </details>
      {guardrail ? (
        <details className="project-guardrail">
          <summary>Formulation and limits</summary>
          <p className="project-standing-banner">{guardrail.standing_banner}</p>
          <dl>
            <dt>Canonical formulation</dt>
            <dd>{guardrail.canonical_formulation}</dd>
            <dt>Variant distinctions</dt>
            <dd>{guardrail.variant_distinctions}</dd>
          </dl>
          <ul className="project-guardrail-sources">
            {guardrail.authoritative_references.map((href) => (
              <li key={href}><a href={href}>{href}</a></li>
            ))}
          </ul>
        </details>
      ) : null}
      <p className="project-source">
        {project.sources.map((source, index) => (
          <span key={source.href}>
            {index > 0 ? " · " : null}
            <a href={source.href}>{source.label}</a>
          </span>
        ))}
      </p>
      <p className="btn-row">
        {/* A document navigation preserves the project and fragment, including without JavaScript. */}
        <a className="btn-quiet" href={project.sponsor_draft_path}>
          {project.kind === "open_problem" ? "Use this brief" : "Prepare a private brief"}
          <span className="sr-only"> for {project.title}</span>
        </a>
      </p>
    </article>
  );
}

export default function ResearchProjectsPage() {
  const openProjects = researchProjects.filter((project) => project.kind === "open_problem");
  const calibrationProjects = researchProjects.filter((project) => project.kind === "calibration");
  return (
    <main className="landing col projects-page" id="content">
      <header className="masthead projects-head">
        <h1>Research projects</h1>
        <p>
          Explore open questions in mathematics, algorithms, and astronomy. Each brief includes
          a public baseline and a first experiment you can run in your own harness.
        </p>
        <p className="quiet">
          {researchProjectsIntroduction}{" "}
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
          <ul className="project-index">
            {openProjects.map((project) => (
              <li key={project.id}>
                <a href={`#${project.id}`}>{project.title}</a>
              </li>
            ))}
          </ul>
        </details>
        <ul className="project-brief-list">
          {openProjects.map((project) => (
            <li key={project.id}>
              <ProjectBrief project={project} />
            </li>
          ))}
        </ul>
      </section>
      <section aria-labelledby="calibration-projects-title">
        <h2 id="calibration-projects-title">Reproduction and calibration</h2>
        <ul className="project-brief-list">
          {calibrationProjects.map((project) => (
            <li key={project.id}>
              <ProjectBrief project={project} />
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
