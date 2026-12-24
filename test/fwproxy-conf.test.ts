// deploy/fwproxy.conf, read as text: the path of the latest final release must be as closed as the
// release list's. (nginx itself is not run here.)
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LATEST_URL, RELEASES_URL } from "../src/catalog/releases";

const conf = readFileSync(new URL("../deploy/fwproxy.conf", import.meta.url), "utf8");

/** The directives of one `location = <path>` block, without comments and indentation. */
function directives(path: string): string[] {
  const from = conf.indexOf(`location = ${path} {`);
  if (from === -1) return [];
  const body = conf.slice(from, conf.indexOf("\n    }\n", from));
  return body
    .split("\n")
    .slice(1)
    .map((l) => l.replace(/(^|\s)#.*$/, "").trim())
    .filter((l) => l !== "");
}

describe("the firmware proxy", () => {
  const api = "https://api.github.com/repos/embermesh-rs/embermesh/releases";

  it("serves both documents the page asks for", () => {
    expect(directives(RELEASES_URL)).toContain(`set $fw_api "${api}?per_page=10";`);
    expect(directives(LATEST_URL)).toContain(`set $fw_api "${api}/latest";`);
  });

  it("limits and checks the latest release like the list, and caches its 404 too", () => {
    const list = directives(RELEASES_URL);
    expect(list).toContain("limit_req zone=fwrate burst=40 nodelay;");
    expect(list).toContain("proxy_cache_valid 200 5m;");
    expect(
      directives(LATEST_URL).map((l) =>
        l
          .replace(`${api}/latest`, `${api}?per_page=10`)
          .replace("proxy_cache_valid 200 404 5m;", "proxy_cache_valid 200 5m;"),
      ),
    ).toEqual(list);
    expect(directives(LATEST_URL)).toContain("proxy_cache_valid 200 404 5m;");
  });
});
