// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { HealthProblemDto } from "../../src/shared/contracts/problems.js";
import {
  EMPTY_PROBLEM_FILTERS,
  filterProblems,
  sortProblems,
} from "../../src/web/features/problems/model.js";
import { ProblemRow } from "../../src/web/pages/ProblemsPage.js";

function problem(
  id: string,
  severity: HealthProblemDto["severity"],
  ruleId: HealthProblemDto["ruleId"],
  kind: HealthProblemDto["target"]["kind"],
  path: string,
  platformIds: string[],
): HealthProblemDto {
  return {
    id,
    ruleId,
    code: ruleId === "H001" ? "broken-symlink" : "scan-depth-exceeded",
    title: ruleId === "H001" ? "Broken symlink" : "Scan depth exceeded",
    severity,
    message: `${id} message`,
    target: {
      kind,
      id: `${kind}-${id}`,
      label: `${id} label`,
      path,
      variantId: kind === "instance" ? `variant-${id}` : null,
      platformIds,
    },
  };
}

describe("Problems UI model", () => {
  const problems = [
    problem("broken", "error", "H001", "instance", "/skills/broken", ["claude-code"]),
    problem("depth", "info", null, "root", "/skills", ["codex"]),
  ];

  afterEach(() => cleanup());

  it("combines text, severity, rule and target filters", () => {
    expect(
      filterProblems(problems, {
        ...EMPTY_PROBLEM_FILTERS,
        search: "claude",
        severity: "error",
        ruleId: "H001",
        targetKind: "instance",
      }).map((item) => item.id),
    ).toEqual(["broken"]);

    expect(
      filterProblems(problems, {
        ...EMPTY_PROBLEM_FILTERS,
        ruleId: "operational",
        targetKind: "root",
      }).map((item) => item.id),
    ).toEqual(["depth"]);
  });

  it("sorts deterministically by severity, rule and path", () => {
    expect(sortProblems(problems, "severity").map((item) => item.id)).toEqual(["broken", "depth"]);
    expect(sortProblems(problems, "path").map((item) => item.id)).toEqual(["depth", "broken"]);
  });

  it("renders instance findings as links to their detail route", () => {
    render(createElement(ProblemRow, { problem: problems[0] as HealthProblemDto }));
    expect(screen.getByText("Broken symlink")).toBeDefined();
    expect(screen.getByRole("link", { name: "/skills/broken" }).getAttribute("href")).toBe(
      "#/instances/instance-broken",
    );
  });
});
