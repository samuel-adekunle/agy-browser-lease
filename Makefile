.PHONY: build typecheck lint test check validate

build:
	bun build src/cli.ts --outfile hooks/browser-lease.mjs --target=node --format=esm
	chmod +x hooks/browser-lease.mjs

typecheck:
	bunx tsc --noEmit
	bunx tsc -p tsconfig.test.json --noEmit

lint:
	bunx biome check src tests

test:
	bun test

check: build typecheck lint test

validate:
	agy plugin validate . --strict --json
