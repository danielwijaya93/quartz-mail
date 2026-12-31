.PHONY: build-client build-go test-go fmt-check verify clean

EMBED_DIR := internal/server/clientdist
OUT_BIN := dist/quartz-mail
VERSION ?= $(shell node -p "require('./package.json').version" 2>/dev/null || echo 1.0.0)
LDFLAGS := -s -w -X github.com/danielwijaya93/quartz-mail/internal/server.AppVersion=$(VERSION)

build-client:
	npm run build:client

build-go: build-client
	mkdir -p $(EMBED_DIR)
	find $(EMBED_DIR) -mindepth 1 ! -name '.gitkeep' -delete
	cp -r dist/client/* $(EMBED_DIR)/
	CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o $(OUT_BIN) ./cmd/quartz-mail

fmt-check:
	test -z "$$(gofmt -l cmd internal)"

test-go: fmt-check
	go vet ./...
	go test -race -cover ./...

verify:
	npm run typecheck
	npm run lint
	npm run test:coverage
	npm run build
	$(MAKE) test-go
	$(MAKE) build-go

clean:
	rm -rf $(EMBED_DIR)/* $(OUT_BIN) dist/quartz-mail-go
	touch $(EMBED_DIR)/.gitkeep
