import {
  deferPublicWatchRefresh,
  type PublicWatchBrowser,
} from "./public-watch-browser";

export type WorkshopWatchBrowser = PublicWatchBrowser & {
  readonly document: PublicWatchBrowser["document"] & Pick<Document, "querySelector">;
};

/** A blurred or disabled request form can still hold a private note or an
 * uncertain delivery. Keep it mounted until resolved; access loss must still
 * replace the private view immediately. Only marker presence is inspected. */
export function deferWorkshopWatchRefresh(
  reason: "change" | "access",
  browser: WorkshopWatchBrowser,
): boolean {
  return reason === "change" && (
    deferPublicWatchRefresh(browser) ||
    browser.document.querySelector("[data-workshop-revision-request-pending]") !== null
  );
}
