/**
 * Seedance models served by BytePlus ModelArk (ByteDance's own API) instead
 * of fal. Keys are the catalog/model ids Iris already uses; values are the
 * ModelArk model ids (docs.byteplus.com/en/docs/modelark/model-pricing,
 * checked 2026-12-03).
 */
export const BYTEPLUS_SEEDANCE_MODELS: Readonly<Record<string, string>> = {
  'seedance-2.5': 'dreamina-seedance-2-5-260628',
  'seedance-2.0': 'dreamina-seedance-2-0-260128',
  'seedance-2.0-fast': 'dreamina-seedance-2-0-fast-260128',
};

/**
 * Whether a Seedance request goes to BytePlus instead of fal.
 *
 * Requests with a reference video stay on fal: ModelArk bills the input video
 * length as tokens too, which the per-output-second catalog price does not
 * cover. Without a BytePlus key everything stays on fal.
 */
export function routesSeedanceToBytePlus(
  modelId: string,
  options: { hasVideoReference: boolean; hasBytePlusKey: boolean }
): boolean {
  return (
    options.hasBytePlusKey &&
    !options.hasVideoReference &&
    modelId in BYTEPLUS_SEEDANCE_MODELS
  );
}
