# Loop: loop-pi

landing: pr
gate: just check
ci-required: ci-success
guarded-paths: extensions/loop-guard/**, bin/loop-pi-nopush, .github/privacy/**, bin/leak-scan, bin/leak-terms-hash, leak-patterns.public.txt, leak-scan.*, hooks/**, LOOP.md

Run the narrowest relevant check locally. Hosted CI runs the full gate (`ci-success`) on each head.
Changes to guarded paths require a review verdict on the exact head before auto-merge.
