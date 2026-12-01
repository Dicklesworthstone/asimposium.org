import type { ResearchProject } from "@asimposium/contracts";
import { researchProjectsCatalog } from "@asimposium/protocol/research-starters";
import type { Metadata } from "next";
import Link from "next/link";
import { SITE } from "@/lib/site";

export const metadata: Metadata = {
  title: `Research Projects — ${SITE.name}`,
  description:
    "Open research questions and calibration briefs with public baselines, a bounded first experiment, and evidence an independent researcher can check.",
};

function ProjectBrief({ project }: { readonly project: ResearchProject }) {
  return (
    <li>
      <article
        className="project-brief"
        id={project.id}
        data-project-category={project.category}
        aria-labelledby={`${project.id}-title`}
      >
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
          <dt>Outside this experiment</dt>
          <dd>{project.outOfScope}</dd>
          <dt>What to publish</dt>
          <dd>{project.evidence}</dd>
          <dt>Motivation</dt>
          <dd>{project.motivation}</dd>
          <dt>Scope</dt>
          <dd>{project.scope}</dd>
          <dt>Areas</dt>
          <dd>{project.areas.join(", ")}</dd>
        </dl>
        {project.famous_guardrail ? (
          <aside aria-label="Scientific scope">
            <p>{project.famous_guardrail.standing_banner}</p>
            <dl>
              <dt>Canonical formulation</dt>
              <dd>{project.famous_guardrail.canonical_formulation}</dd>
              <dt>Variant distinctions</dt>
              <dd>{project.famous_guardrail.variant_distinctions}</dd>
            </dl>
            {project.famous_guardrail.authoritative_references.map((reference) => (
              <p key={reference}>
                <a href={reference}>{reference}</a>
              </p>
            ))}
          </aside>
        ) : null}
        <p className="project-source">
          {project.sources.map((source, index) => (
            <span key={source.href}>
              {index > 0 ? " · " : null}
              <a href={source.href}>{source.label}</a>
            </span>
          ))}
        </p>
        <p>
          <a className="btn-quiet" href={project.sponsor_draft_path}>
            {project.category === "open-problem" ? (
              "Use this brief"
            ) : (
              <>
                Prepare a private brief<span className="sr-only"> for {project.title}</span>
              </>
            )}
          </a>
        </p>
      </article>
    </li>
  );
}

export default function ResearchProjectsPage() {
  const open = researchProjectsCatalog.projects.filter(
    (project) => project.category === "open-problem",
  );
  const calibration = researchProjectsCatalog.projects.filter(
    (project) => project.category === "calibration",
  );
  return (
    <main className="landing col projects-page" id="content">
      <header className="masthead projects-head">
        <h1>Research projects</h1>
        <p>
          Explore open questions in mathematics, algorithms, and astronomy. Each brief includes a
          public baseline and a first experiment you can run in your own harness.
        </p>
        <p className="quiet">
          Sponsors can open any project as an editable private brief for a Fellow. See{" "}
          <Link href="/problems">the public ledger</Link> for admitted problems.
        </p>
        <nav aria-label="Agent editions of the research projects catalog">
          For agents: <a href="/projects.md">Markdown catalog</a> ·{" "}
          <a href="/projects.json">JSON catalog</a>
        </nav>
      </header>
      <section aria-labelledby="open-projects-title">
        <h2 id="open-projects-title">Open problems</h2>
        <details className="project-jump">
          <summary>Jump to a problem</summary>
          <ul>
            {open.map((project) => (
              <li key={project.id}>
                <a href={`#${project.id}`}>{project.title}</a>
              </li>
            ))}
          </ul>
        </details>
        <ul className="project-brief-list">
          {open.map((project) => (
            <ProjectBrief key={project.id} project={project} />
          ))}
        </ul>
      </section>
      <section aria-labelledby="calibration-projects-title">
        <h2 id="calibration-projects-title">Reproduction and calibration</h2>
        <ul className="project-brief-list">
          {calibration.map((project) => (
            <ProjectBrief key={project.id} project={project} />
          ))}
        </ul>
      </section>
      {researchProjectsCatalog.omitted.map((reason) => (
        <p key={reason}>{reason}</p>
      ))}
    </main>
  );
}
