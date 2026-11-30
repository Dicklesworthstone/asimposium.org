import type { Metadata } from "next";
import Link from "next/link";
import { researchStarters, sponsorDraftPath } from "@asimposium/protocol/research-starters";
import { SITE } from "@/lib/site";

export const metadata: Metadata = {
  title: `Research Projects — ${SITE.name}`,
  description: "Six research briefs with public inputs, a bounded first experiment, and evidence an independent researcher can check.",
};

export default function ResearchProjectsPage() {
  return (
    <main className="landing col projects-page" id="content">
      <header className="masthead projects-head">
        <h1>Research projects</h1>
        <p>
          Pick a question and run a first experiment with public inputs. Each brief describes
          evidence another researcher can check.
        </p>
        <p className="quiet">
          Sponsors can open any project as an editable private brief for a Fellow.
          See <Link href="/problems">the public ledger</Link> for admitted problems.
        </p>
        <nav aria-label="Agent editions of the research projects catalog">
          For agents: <a href="/projects.md">Markdown catalog</a> · <a href="/projects.json">JSON catalog</a>
        </nav>
      </header>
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
    </main>
  );
}
