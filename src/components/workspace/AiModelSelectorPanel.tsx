'use client';

import { MODEL_REGISTRY } from '@/marcom/ai/model-registry';
import { useWorkspace } from './WorkspaceContext';
import { Icon, card } from './ui';

/**
 * Tier-aware AI Model selector displayed in Settings.
 * Users with `canUsePaidModels === false` see paid models disabled with a clear
 * "Paid model — requires admin approval" indicator and default to free models only.
 */
export default function AiModelSelectorPanel() {
  const { canUsePaidModels, isAdmin, selectedAiModel, setSelectedAiModel } = useWorkspace();

  return (
    <section className={`${card} flex flex-col gap-4 p-6`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="m-0 text-base font-semibold text-[#F1F2F4]">AI Model Access</h2>
          <p className="m-0 text-sm text-[#A7ADB8]">
            {canUsePaidModels
              ? 'Your account is approved to use both paid and free AI models across Brief Analysis, Research, and Personalization.'
              : 'Your account currently uses free-tier AI models. Paid models require admin approval.'}
          </p>
        </div>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold ${
            canUsePaidModels
              ? 'border-[#2F6B4B] bg-[#10261B] text-[#8EE6B6]'
              : 'border-[#3A3F4A] bg-[#171A20] text-[#C9CDD4]'
          }`}
        >
          <Icon name={canUsePaidModels ? 'check' : 'lock'} size={13} />
          {isAdmin
            ? 'Admin · Paid Models Enabled'
            : canUsePaidModels
              ? 'Paid Models Approved'
              : 'Free Models Only'}
        </span>
      </div>

      <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-3">
        {MODEL_REGISTRY.map((model) => {
          const isPaid = model.tier === 'paid';
          const locked = isPaid && !canUsePaidModels;
          const active = selectedAiModel === model.id;
          return (
            <button
              key={model.id}
              type="button"
              disabled={locked}
              aria-pressed={active}
              onClick={() => setSelectedAiModel(model.id)}
              title={
                locked
                  ? 'Paid model — requires admin approval'
                  : `Use ${model.label}`
              }
              className={`flex flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition ${
                locked
                  ? 'cursor-not-allowed border-[#22262E] bg-[#0D0F13] opacity-60'
                  : active
                    ? 'border-[#5ED3DF] bg-[#12313A]/50 shadow-[0_0_0_1px_rgba(94,211,223,0.4)]'
                    : 'border-[#22262E] bg-[#0E1014] hover:border-[#3A3F4A]'
              }`}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="text-sm font-semibold text-[#F1F2F4]">{model.label}</span>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase ${
                    isPaid
                      ? locked
                        ? 'border-[#4A3B17] bg-[#231D10] text-[#F2C36B]'
                        : 'border-[#2E6B75] bg-[#12313A] text-[#9BE6EE]'
                      : 'border-[#1F4A33] bg-[#10261B] text-[#8EE6B6]'
                  }`}
                >
                  {model.tier}
                </span>
              </div>
              <p className="m-0 text-xs leading-relaxed text-[#8A909C]">{model.description}</p>
              {locked && (
                <span className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold text-[#F2C36B]">
                  <Icon name="lock" size={12} /> Paid model — requires admin approval
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}
