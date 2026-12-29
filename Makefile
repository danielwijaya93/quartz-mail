.PHONY: build-client build-go test-go clean

EMBED_DIR := internal/server/clientdist
OUT_BIN := dist/quartz-mail-go

build-client:
	npm run build:client

build-go: build-client
	mkdir -p $(EMBED_DIR)
	find $(EMBED_DIR) -mindepth 1 ! -name '.gitkeep' -delete
	cp -r dist/client/* $(EMBED_DIR)/
	CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o $(OUT_BIN) ./cmd/quartz-mail

test-go:
	go test -race ./...

clean:
	rm -rf $(EMBED_DIR)/* $(OUT_BIN)
	touch $(EMBED_DIR)/.gitkeep
