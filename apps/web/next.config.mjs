import process from 'node:process';
import constants from 'next/constants.js';
import { webSettings } from '../../packages/shared/src/release.ts';

export default function configuration(phase) {
  if (phase === constants.PHASE_PRODUCTION_SERVER) webSettings(process.env);
  return {
    poweredByHeader: false,
    ...(process.env.RELEASE_ID ? { generateBuildId: async () => process.env.RELEASE_ID } : {})
  };
}
