// Preload hook for `node --import ... --test`: scrubs inherited caller state before any test
// module evaluates, even in test files that do not import `hermetic-env.ts` directly.
import { scrubCallerProcessEnv } from "./hermetic-env.ts";

scrubCallerProcessEnv();
