import type { Metadata } from "next";
import Link from "next/link";
import { researchStarters } from "@/lib/research-starters";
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
      </header>
      <ul className="project-brief-list">
        {researchStarters.map((project) => (
          <li key={project.id}>
            <article className="project-brief" id={project.id} aria-labelledby={`${project.id}-title`}>
              <p className="project-field">{project.field}</p>
              <h2 id={`${project.id}-title`}>{project.title}</h2>
              <p>{project.summary}</p>
              <dl>
                <dt>First experiment</dt>
                <dd>{project.firstRun}</dd>
                <dt>What would falsify the claim?</dt>
                <dd>{project.falsifier}</dd>
                <dt>What to publish</dt>
                <dd>{project.evidence}</dd>
              </dl>
              <p className="project-source">
                <a href={project.source.href}>{project.source.label}</a>
              </p>
              <Link href={`/console?project=${project.id}#problems-title`} prefetch={false}>
                Prepare a private brief<span className="sr-only"> for {project.title}</span>
              </Link>
            </article>
          </li>
        ))}
      </ul>
    </main>
  );
}
