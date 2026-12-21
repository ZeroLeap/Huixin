"use strict";

// Read cached numeric catalog references only. Source configuration and accepted
// session snapshots remain separate; this helper never resolves credentials.
function withProviderMetadata(modelSources, source, model) {
  if (!source?.id || !model?.id) return model;
  const metadata = modelSources?.getModelMetadata?.(source.id, model.id);
  return metadata ? { ...model, providerMetadata: metadata } : model;
}

module.exports = { withProviderMetadata };
