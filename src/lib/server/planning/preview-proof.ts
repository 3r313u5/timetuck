import { createHmac, randomBytes } from "node:crypto";
import type { ConfirmRequest, PlanProposal, ProposalRow } from "../../planning-model.ts";
import { LOCAL_FALLBACK_SECRET, resolveAuthSecret, safeEqual } from "../crypto.ts";
import { invalidPlanning } from "./input.ts";

type PlanRequest = ConfirmRequest["request"];
type PreviewStore = typeof globalThis & { __timetuckPreviewKey?: Buffer };

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, canonical(record[key])]));
}

function signature(userId: string, request: PlanRequest, proposal: PlanProposal) {
  const secret = resolveAuthSecret();
  const processStore = globalThis as PreviewStore;
  const key = secret === LOCAL_FALLBACK_SECRET ? (processStore.__timetuckPreviewKey ??= randomBytes(32)) : secret;
  return createHmac("sha256", key).update(JSON.stringify(canonical(["timetuck.planning.preview.v1", userId, request, proposal])))
    .digest("base64url");
}

function mapIdentifiers(proposal: PlanProposal, transform: (id: string) => string): PlanProposal {
  const row = (value: ProposalRow) => ({ ...value, id: transform(value.id), dependsOn: value.dependsOn.map(transform) });
  return { ...proposal, rows: proposal.rows.map(row), manualAlternatives: proposal.manualAlternatives.map(row) };
}

// Los IDs son opacos para el cliente. La firma incluye las filas sin seleccionar,
// los efectos de publicación y las precondiciones, además de la cuenta y la búsqueda.
export function signPreview(userId: string, request: PlanRequest, proposal: PlanProposal): PlanProposal {
  const proof = signature(userId, request, proposal);
  return mapIdentifiers(proposal, id => `${id}~${proof}`);
}

export function assertPreview(userId: string, command: ConfirmRequest) {
  const proof = (command.proposal.rows[0] ?? command.proposal.manualAlternatives[0])?.id.split("~").at(-1);
  const invalid = () => invalidPlanning("La propuesta no es válida para esta cuenta. Vuelve a previsualizarla.");
  if (!proof || !/^[\w-]{43}$/.test(proof)) throw invalid();
  const plain = mapIdentifiers(command.proposal, id => {
    if (!id.endsWith(`~${proof}`)) throw invalid();
    return id.slice(0, -44);
  });
  if (!safeEqual(proof, signature(userId, command.request, plain))) throw invalid();
}
