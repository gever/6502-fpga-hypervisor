.PHONY: all toolchain build test serve clean

all: build

toolchain:
	./tools/install_cc65.sh

build:
	$(MAKE) -C os-6502 all

test: build
	cd sim-wasm && npm test

serve: build
	@echo "Serving simulator at http://localhost:8000/sim-wasm/"
	python3 -m http.server 8000

clean:
	$(MAKE) -C os-6502 clean
