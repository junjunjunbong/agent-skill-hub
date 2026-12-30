// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PlatformObservationDto,
  SkillInstanceDto,
  SkillVariantDto,
} from "../../src/shared/contracts/skills.js";
import { MarkdownView, markdownBody } from "../../src/web/components/MarkdownView.js";
import { VirtualList } from "../../src/web/components/VirtualList.js";
import {
  buildInstanceRows,
  buildSkillRows,
  EMPTY_FILTERS,
  filterInstanceRows,
  filterSkillRows,
  sortInstanceRows,
} from "../../src/web/features/inventory/joins.js";
import { hrefTo, parseHash } from "../../src/web/lib/router.js";
import { downloadCsv } from "../../src/web/lib/export.js";

function variant(id: string, name: string): SkillVariantDto {
  return {
    id,
    groupId: `group-${id}`,
    skillMdHash: `content-${id}`,
    manifestHash: `manifest-${id}`,
    name,
    description: `${name} description`,
    frontmatter: { name },
    rawFrontmatterPreview: null,
    instanceIds: [`instance-${id}`],
    health: { errorCount: 0, warningCount: 1, infoCount: 0 },
  };
}

function instance(id: string, variantId: string, name: string): SkillInstanceDto {
  return {
    id,
    variantId,
    lexicalPath: `/projects/demo/.claude/skills/${name}`,
    resolvedPath: `/projects/demo/.claude/skills/${name}`,
    skillMdPath: `/projects/demo/.claude/skills/${name}/SKILL.md`,
    scope: "project",
    linkType: "symlink",
    symlinkTarget: `/shared/${name}`,
    readOnly: false,
    projectId: "project-1",
    sourceRootId: "root-1",
    modifiedAt: "2026-07-17T00:00:00.000Z",
    sizeBytes: 100,
    fileCount: 1,
    treeTruncated: false,
    nestedSkillDirs: [],
    issues: [{ code: "missing-name", severity: "warning", message: "missing name" }],
  };
}

function observation(instanceId: string): PlatformObservationDto {
  return {
    id: `observation-${instanceId}`,
    platformId: "claude-code",
    instanceId,
    rootId: "root-1",
    sourceKind: "shared",
    effectiveScope: "project",
    readOnly: false,
    detectedAt: "2026-07-17T00:00:00.000Z",
  };
}

describe("Phase 3 inventory UI helpers", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("combines every path, platform, scope, project, status, link and source filter", () => {
    const targetVariant = variant("target", "Target Skill");
    const otherVariant = variant("other", "Other Skill");
    const targetInstance = instance("instance-target", targetVariant.id, "target-skill");
    const otherInstance = {
      ...instance("instance-other", otherVariant.id, "other-skill"),
      scope: "global" as const,
      projectId: null,
      linkType: "directory" as const,
      issues: [],
    };
    const observations = [observation(targetInstance.id), observation(otherInstance.id)];
    const filters = {
      ...EMPTY_FILTERS,
      search: "target",
      platformId: "claude-code",
      scope: "project" as const,
      projectId: "project-1",
      status: "warning" as const,
      linkType: "symlink" as const,
      sourceKind: "shared" as const,
    };

    const instanceRows = buildInstanceRows(
      [targetVariant, otherVariant],
      [targetInstance, otherInstance],
      observations,
    );
    const skillRows = buildSkillRows(
      [targetVariant, otherVariant],
      [targetInstance, otherInstance],
      observations,
    );

    expect(filterInstanceRows(instanceRows, filters).map((row) => row.instance.id)).toEqual([
      targetInstance.id,
    ]);
    expect(filterSkillRows(skillRows, filters).map((row) => row.variant.id)).toEqual([
      targetVariant.id,
    ]);
    expect(instanceRows[0]?.contentHash).toBe(targetVariant.skillMdHash);
  });

  it("sorts a 1,000-instance inventory without dropping entries", () => {
    const variants = Array.from({ length: 1_000 }, (_, index) =>
      variant(`v-${index}`, `Skill ${String(index).padStart(4, "0")}`),
    );
    const instances = variants.map((item, index) =>
      instance(`instance-v-${index}`, item.id, `skill-${String(index).padStart(4, "0")}`),
    );
    const observations = instances.map((item) => observation(item.id));
    const rows = sortInstanceRows(buildInstanceRows(variants, instances, observations), "name");

    expect(rows).toHaveLength(1_000);
    expect(rows[0]?.skillName).toBe("Skill 0000");
    expect(rows.at(-1)?.skillName).toBe("Skill 0999");
  });

  it("virtualizes a 1,000-row list instead of mounting every row", () => {
    const items = Array.from({ length: 1_000 }, (_, index) => `row-${index}`);
    render(
      <div style={{ height: 480 }}>
        <VirtualList
          items={items}
          rowHeight={40}
          label="Large inventory"
          renderRow={(item) => <div>{item}</div>}
        />
      </div>,
    );

    const rowGroup = screen.getByRole("rowgroup", { name: "Large inventory" });
    expect((rowGroup.firstElementChild as HTMLElement).style.height).toBe("40000px");
    // jsdom has no layout engine, so the visible range may be empty; what
    // matters here is that the 1,000-row spacer exists without 1,000 nodes.
    const mounted = screen.queryAllByText(/^row-/);
    expect(mounted.length).toBeLessThan(100);
  });

  it("keeps raw HTML inert in Markdown previews", () => {
    const { container } = render(
      <MarkdownView
        markdown={
          '# Safe\n\n<script>window.pwned = true</script>\n\n<img src="x" onerror="alert(1)">'
        }
      />,
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("heading", { name: "Safe" })).toBeDefined();
  });

  it("never loads external images and shows their alt text instead", () => {
    const { container } = render(
      <MarkdownView markdown="Before ![tracker](https://evil.example/pixel.png) after" />,
    );

    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).not.toContain("evil.example");
    expect(screen.getByText("[External image blocked: tracker]")).toBeDefined();
  });

  it.each([
    ["![x](http://evil.example/a.png)", "[External image blocked: x]"],
    ["![x](//evil.example/a.png)", "[External image blocked: x]"],
    ["![x][ref]\n\n[ref]: https://evil.example/a.png", "[External image blocked: x]"],
    ["[![x](https://evil.example/a.png)](https://example.com)", "[External image blocked: x]"],
    ["![](https://evil.example/a.png)", "[External image blocked]"],
    ["![x](data:image/svg+xml;base64,PHN2Zz4=)", "[Image not displayed: x]"],
    ["![x](javascript:alert(1))", "[Image not displayed: x]"],
    ["![x](file:///etc/passwd)", "[Image not displayed: x]"],
    ["![x](./diagram.png)", "[Image not displayed: x]"],
  ])("renders no image element for %s", (markdown, placeholder) => {
    const { container } = render(<MarkdownView markdown={markdown} />);
    expect(container.querySelector("img, image, picture, source")).toBeNull();
    expect(screen.getByText(placeholder)).toBeDefined();
  });

  it("keeps web, mail and in-page links and disarms every other protocol", () => {
    const linkFor = (url: string): HTMLAnchorElement | null => {
      const { container } = render(<MarkdownView markdown={`[link](${url})`} />);
      return container.querySelector("a");
    };

    for (const url of ["https://example.com/", "http://example.com/", "//example.com/"]) {
      expect(linkFor(url)?.getAttribute("href"), url).toBe(url);
      expect(linkFor(url)?.getAttribute("rel"), url).toBe("noopener noreferrer");
    }
    for (const url of ["mailto:a@example.com", "#usage", "references/guide.md"]) {
      expect(linkFor(url)?.getAttribute("href"), url).toBe(url);
      expect(linkFor(url)?.hasAttribute("rel"), url).toBe(false);
    }
    for (const url of [
      "javascript:alert(1)",
      "vbscript:x",
      "file:///etc/passwd",
      "data:text/html,x",
      "irc://example.com",
      "xmpp:a@example.com",
    ]) {
      expect(linkFor(url)?.textContent, url).toBe("link");
      expect(linkFor(url)?.hasAttribute("href"), url).toBe(false);
    }
  });

  it("renders the Markdown body without repeating YAML frontmatter", () => {
    const source = "---\nname: demo\ndescription: Demo skill\n---\n\n# Demo\n\nBody";
    expect(markdownBody(source)).toBe("\n# Demo\n\nBody");
    render(<MarkdownView markdown={source} />);

    expect(screen.getByRole("heading", { name: "Demo" })).toBeDefined();
    expect(screen.queryByText("name: demo")).toBeNull();
  });

  it("parses deep links and survives malformed encoded segments", () => {
    expect(parseHash("#/instances/abc?platform=codex")).toMatchObject({
      page: "instances",
      params: ["abc"],
    });
    expect(parseHash("#/skills/%E0%A4%A").params).toEqual(["%E0%A4%A"]);
    expect(hrefTo(["projects", "a b"], { platform: "claude-code" })).toBe(
      "#/projects/a%20b?platform=claude-code",
    );
  });

  it("dispatches CSV downloads through a temporary attached link", async () => {
    const objectUrl = "blob:inventory";
    const createObjectUrl = vi.fn(() => objectUrl);
    const revokeObjectUrl = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {
      expect(document.querySelector(`a[href="${objectUrl}"]`)).not.toBeNull();
    });
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: createObjectUrl,
      revokeObjectURL: revokeObjectUrl,
    });

    downloadCsv("skills.csv", ["name", "path"], [{ name: "demo", path: "/tmp/demo,skill" }]);

    expect(createObjectUrl).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    expect(document.querySelector(`a[href="${objectUrl}"]`)).toBeNull();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(revokeObjectUrl).toHaveBeenCalledWith(objectUrl);
  });
});
