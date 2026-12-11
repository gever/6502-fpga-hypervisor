# Build system for the W65C02S Hypervisor Kernel and User Tasks (cc65 suite).

ROOT       := $(abspath ..)
CC65_LOCAL := $(ROOT)/toolchain/cc65/bin

ifneq ($(wildcard $(CC65_LOCAL)/ca65),)
  CC65_BIN := $(CC65_LOCAL)
else
  CC65_BIN := $(shell dirname $$(command -v ca65 2>/dev/null || echo /usr/bin/ca65))
endif

CA65   := $(CC65_BIN)/ca65
CC65   := $(CC65_BIN)/cc65
LD65   := $(CC65_BIN)/ld65
DA65   := $(CC65_BIN)/da65
CC65_LIB := $(abspath $(CC65_BIN)/../share/cc65/lib/sim65c02.lib)

BUILD  := build
SIMBIN := $(ROOT)/sim-wasm/bin

CAFLAGS := --cpu 65C02 -I include -g
CFLAGS  := -t none --cpu 65C02 -O --standard c99 -I include -g

ASM_TASKS := task1_counter task2_fib task3_rogue
C_TASKS   := task4_c

ALL_BINS := $(BUILD)/kernel.bin \
            $(patsubst %,$(BUILD)/%.bin,$(ASM_TASKS) $(C_TASKS))

SIM_BINS := $(patsubst $(BUILD)/%.bin,$(SIMBIN)/%.bin,$(ALL_BINS)) \
            $(SIMBIN)/manifest.json

C_RUNTIME_OBJS := $(BUILD)/crt0.o $(BUILD)/syscalls.o $(BUILD)/libhyper.o

.PHONY: all clean check verify

all: $(ALL_BINS) $(SIM_BINS) check

$(BUILD) $(SIMBIN):
	mkdir -p $@

# --- Hypervisor Kernel ($E000-$FFFF) ---
$(BUILD)/kernel.o: kernel/kernel.s include/hypervisor.inc | $(BUILD)
	$(CA65) $(CAFLAGS) -l $(BUILD)/kernel.lst -o $@ $<

$(BUILD)/kernel.bin: $(BUILD)/kernel.o cfg/kernel.cfg | $(BUILD)
	$(LD65) -C cfg/kernel.cfg -m $(BUILD)/kernel.map -Ln $(BUILD)/kernel.lbl -o $@ $<

# --- C User Runtime ---
$(BUILD)/crt0.o: user/crt0.s include/hypervisor.inc | $(BUILD)
	$(CA65) $(CAFLAGS) -l $(BUILD)/crt0.lst -o $@ $<

$(BUILD)/syscalls.o: user/syscalls.s include/hypervisor.inc | $(BUILD)
	$(CA65) $(CAFLAGS) -l $(BUILD)/syscalls.lst -o $@ $<

$(BUILD)/libhyper.s: user/libhyper.c include/hypervisor.h | $(BUILD)
	$(CC65) $(CFLAGS) -o $@ $<

$(BUILD)/libhyper.o: $(BUILD)/libhyper.s | $(BUILD)
	$(CA65) $(CAFLAGS) -o $@ $<

# --- Assembly User Tasks ($0200) ---
$(BUILD)/%.o: user/tasks/%.s include/hypervisor.inc | $(BUILD)
	$(CA65) $(CAFLAGS) -l $(BUILD)/$*.lst -o $@ $<

$(BUILD)/task1_counter.bin $(BUILD)/task2_fib.bin $(BUILD)/task3_rogue.bin: $(BUILD)/%.bin: $(BUILD)/%.o cfg/user.cfg
	$(LD65) -C cfg/user.cfg -m $(BUILD)/$*.map -Ln $(BUILD)/$*.lbl -o $@ $<

# --- C User Tasks ($0200) ---
$(BUILD)/task4_c.s: user/tasks/task4_c.c include/hypervisor.h | $(BUILD)
	$(CC65) $(CFLAGS) -o $@ $<

$(BUILD)/task4_c.o: $(BUILD)/task4_c.s | $(BUILD)
	$(CA65) $(CAFLAGS) -l $(BUILD)/task4_c.lst -o $@ $<

$(BUILD)/task4_c.bin: $(BUILD)/task4_c.o $(C_RUNTIME_OBJS) cfg/user.cfg
	$(LD65) -C cfg/user.cfg -m $(BUILD)/task4_c.map -Ln $(BUILD)/task4_c.lbl -o $@ $< $(C_RUNTIME_OBJS) $(CC65_LIB)

# --- Stage binaries & manifest for the browser simulator ---
$(SIMBIN)/%.bin: $(BUILD)/%.bin | $(SIMBIN)
	cp $< $@

$(SIMBIN)/manifest.json: $(ALL_BINS) | $(SIMBIN)
	python3 ../tools/gen_manifest.py $(BUILD) $@

check: $(ALL_BINS)
	python3 ../tools/check_opcodes.py --role kernel --bin $(BUILD)/kernel.bin --map $(BUILD)/kernel.map --lbl $(BUILD)/kernel.lbl
	@for t in $(ASM_TASKS); do \
		python3 ../tools/check_opcodes.py --role user --asm-task --bin $(BUILD)/$$t.bin --map $(BUILD)/$$t.map --lbl $(BUILD)/$$t.lbl; \
	done
	@for t in $(C_TASKS); do \
		python3 ../tools/check_opcodes.py --role user --bin $(BUILD)/$$t.bin --map $(BUILD)/$$t.map --lbl $(BUILD)/$$t.lbl; \
	done

clean:
	rm -rf $(BUILD) $(SIMBIN)
