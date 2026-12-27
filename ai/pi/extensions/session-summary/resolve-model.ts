import { type ProviderKey, resolveTierMap } from "../lib/model-tiers.js";

export interface SummarizableModel {
  provider: string;
  id: string;
}

export function resolveSummaryModel<T extends SummarizableModel>(
  currentModel: T | undefined,
  findModel: (provider: string, id: string) => T | undefined,
): { model: T; label: string } | undefined {
  if (!currentModel) return undefined;

  const tierMap = resolveTierMap(
    currentModel.provider as ProviderKey,
    currentModel.id,
  );
  const preferred = tierMap
    ? findModel(currentModel.provider, tierMap.fast.modelId)
    : undefined;
  const model = preferred ?? currentModel;
  return { model, label: `${model.provider}/${model.id}` };
}
