import type {
  PromptAction,
  PromptAgentFlavor,
  PromptMode,
  PromptRequest,
} from "../schemas/prompt.js";
import type { InstanceLinkType, SkillScope } from "./skills.js";

export type PromptRiskLevel = "low" | "medium" | "high";

export interface PromptImpactInstanceDto {
  instanceId: string;
  lexicalPath: string;
  resolvedPath: string | null;
  linkType: InstanceLinkType;
  symlinkTarget: string | null;
  scope: SkillScope;
  readOnly: boolean;
  platformIds: string[];
  selectedPlatformIds: string[];
  sharedRoot: boolean;
}

export interface GeneratedPrompt {
  title: string;
  prompt: string;
  affectedPaths: string[];
  affectedPlatforms: string[];
  warnings: string[];
  riskLevel: PromptRiskLevel;
  generatedFromSnapshotId: string;
  impacts: PromptImpactInstanceDto[];
}

export interface PromptPreviewResponse {
  generated: GeneratedPrompt;
  historyEntryId: string | null;
}

export interface PromptTemplateDto {
  action: PromptAction;
  label: string;
  description: string;
  requiresInstruction: boolean;
  mutation: boolean;
  supportedAgentFlavors: PromptAgentFlavor[];
}

export interface PromptTemplatesResponse {
  templates: PromptTemplateDto[];
}

/** Metadata only. Prompt bodies and user instructions are deliberately absent. */
export interface PromptHistoryEntryDto {
  id: string;
  generatedAt: string;
  generatedFromSnapshotId: string;
  action: PromptAction;
  targetVariantId: string;
  targetName: string;
  selectedInstanceIds: string[];
  selectedPlatformIds: string[];
  mode: PromptMode;
  agentFlavor: PromptAgentFlavor;
  riskLevel: PromptRiskLevel;
  title: string;
  affectedPathCount: number;
  affectedPlatformCount: number;
  warningCount: number;
  userInstructionProvided: boolean;
}

export interface PromptHistoryResponse {
  entries: PromptHistoryEntryDto[];
}

export type { PromptAction, PromptAgentFlavor, PromptMode, PromptRequest };
