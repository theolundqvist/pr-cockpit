import { isDraftPr } from "../../../shared/prGrouping.ts";

// author is "all", "me", or a GitHub login; "me" matches nothing until the viewer login is known.
export function filterByAuthorAndDraft(prs, { author, hideDrafts }, viewerLogin) {
  if (author === "all" && !hideDrafts) return prs;
  return prs.filter((pr) => {
    if (hideDrafts && isDraftPr(pr)) return false;
    if (author === "all") return true;
    const login = author === "me" ? (pr.viewerLogin ?? viewerLogin) : author;
    return !!login && pr.author?.toLowerCase() === login.toLowerCase();
  });
}

export function availableAuthors(...lists) {
  return [...new Set(lists.flat().map((pr) => pr.author).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}
