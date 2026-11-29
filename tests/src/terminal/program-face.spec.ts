/**
 * Unit tests for `src/terminal/program-face.ts`: the face a terminal's tab
 * shows as its program comes and goes, with fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROGRAM_FACE_DWELL_MILLISECONDS,
  PROGRAM_NAME_PROMPT_MILLISECONDS,
  ProgramFaceTracker,
} from "../../../src/terminal/program-face.js";
import type { TabFaceName } from "../../../src/terminal/tab-faces.js";

const DWELL = PROGRAM_FACE_DWELL_MILLISECONDS,
  WAIT = PROGRAM_NAME_PROMPT_MILLISECONDS;

/** A tracker on the fake timers, and what it was told to show. */
function track() {
  const onChange = vi.fn<(face: TabFaceName | null) => void>(),
    setTimeout = vi.fn((callback: () => void, milliseconds: number) =>
      globalThis.setTimeout(callback, milliseconds),
    ),
    clearTimeout = vi.fn((handle: ReturnType<typeof globalThis.setTimeout>) => {
      globalThis.clearTimeout(handle);
    }),
    tracker = new ProgramFaceTracker({ clearTimeout, onChange, setTimeout }),
    /** A line without a group number, as one of its own. */
    argv = (...words: string[]): void => {
      tracker.detected({ argv: words });
    },
    /** A line of the group numbered `group`, as the host writes it. */
    inGroup = (group: number, ...words: string[]): void => {
      tracker.detected({ argv: words, group });
    },
    /** The shell's line. */
    shell = (): void => {
      tracker.detected({ argv: [] });
    };
  return { argv, clearTimeout, inGroup, onChange, setTimeout, shell, tracker };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PROGRAM_FACE_DWELL_MILLISECONDS", () => {
  it("is 250 ms: with about 90 ms for a shell to start a job and at most 150 ms for the host to report it, a logo shows within 500 ms", () => {
    // The host's 150 ms, a first read that finds the shell's copy included, is
    // pinned by test_reporter_corrects_a_read_before_the_exec_within_150_ms in
    // test_unix_pseudoterminal.py.
    expect(DWELL).toBe(250);
    expect(90 + 150 + DWELL).toBeLessThan(500);
  });

  it("shows a logo reported 150 ms after the job started by 400 ms", () => {
    const { inGroup, onChange } = track();
    vi.advanceTimersByTime(150);
    inGroup(1, "claude");
    vi.advanceTimersByTime(DWELL - 1);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenCalledExactlyOnceWith("claude");
  });
});

describe("ProgramFaceTracker", () => {
  it("starts with no face", () => {
    const { onChange, tracker } = track();
    expect(tracker.face).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows a program found in the foreground after it stayed there for the dwell, and not before", () => {
    const { inGroup, onChange, tracker } = track();
    inGroup(1, "claude");
    vi.advanceTimersByTime(DWELL - 1);
    expect(onChange).not.toHaveBeenCalled();
    expect(tracker.face).toBeNull();
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenCalledExactlyOnceWith("claude");
    expect(tracker.face).toBe("claude");
  });

  it("goes back to the terminal's icon in the same call when the shell is back", () => {
    const { inGroup, onChange, shell, tracker } = track();
    inGroup(1, "claude");
    vi.advanceTimersByTime(DWELL);
    onChange.mockClear();
    shell();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
    expect(tracker.face).toBeNull();
  });

  it("never shows a mapped program that ends inside the dwell", () => {
    const { inGroup, onChange, shell } = track();
    inGroup(1, "lazygit");
    vi.advanceTimersByTime(DWELL - 10);
    shell();
    vi.runAllTimers();
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([[["ls"]], [["git", "status"]], [["sleep", "5"]], [["-zsh"]]])(
    "never changes for a program of no logo: %j",
    (words) => {
      const { inGroup, onChange, setTimeout, shell } = track();
      inGroup(1, ...words);
      vi.runAllTimers();
      shell();
      vi.runAllTimers();
      expect(onChange).not.toHaveBeenCalled();
      expect(setTimeout).not.toHaveBeenCalled();
    },
  );

  it("waits once for a program that starts through wrappers and then sets its title", () => {
    const { inGroup, onChange, setTimeout } = track();
    inGroup(1, "env", "node", "/x/bin/pi");
    vi.advanceTimersByTime(100);
    inGroup(1, "node", "/x/bin/pi");
    vi.advanceTimersByTime(100);
    inGroup(1, "pi");
    vi.advanceTimersByTime(DWELL - 201);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenCalledExactlyOnceWith("pi");
    expect(setTimeout).toHaveBeenCalledOnce();
  });

  it("calls once in 60 s of the same argv reported every 2 s", () => {
    const { inGroup, onChange } = track();
    for (let elapsed = 0; elapsed < 60_000; elapsed += 2000) {
      inGroup(1, "claude");
      vi.advanceTimersByTime(2000);
    }
    expect(onChange).toHaveBeenCalledExactlyOnceWith("claude");
  });

  it("goes back to the terminal's icon at once for an unknown program in a new group, with no shell between them (fg)", () => {
    const { inGroup, onChange, tracker } = track();
    inGroup(1, "nvim");
    vi.advanceTimersByTime(DWELL);
    onChange.mockClear();
    inGroup(2, "cowsay", "hi");
    expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
    expect(tracker.face).toBeNull();
  });

  it("waits again for another known program, and keeps the logo before it meanwhile", () => {
    const { inGroup, onChange, tracker } = track();
    inGroup(1, "nvim");
    vi.advanceTimersByTime(DWELL);
    inGroup(2, "lazygit");
    expect(tracker.face).toBe("neovim");
    vi.advanceTimersByTime(DWELL);
    expect(onChange.mock.calls).toEqual([["neovim"], ["lazygit"]]);
  });

  it("drops a waiting program when the one shown comes back", () => {
    const { inGroup, onChange } = track();
    inGroup(1, "nvim");
    vi.advanceTimersByTime(DWELL);
    inGroup(2, "lazygit");
    vi.advanceTimersByTime(DWELL - 1);
    inGroup(1, "nvim");
    vi.runAllTimers();
    expect(onChange.mock.calls).toEqual([["neovim"]]);
  });

  describe("a program that changes its argv in its own group", () => {
    /** Replays host lines at their times after Enter, then waits until `end`. */
    function replay(
      lines: readonly (readonly [number, number, readonly string[]])[],
      end: number,
    ) {
      const { onChange, tracker } = track(),
        shown: (readonly [number, TabFaceName | null])[] = [],
        start = Date.now();
      onChange.mockImplementation((face) => {
        shown.push([Date.now() - start, face]);
      });
      for (const [at, group, words] of lines) {
        vi.advanceTimersByTime(at - (Date.now() - start));
        tracker.detected({ argv: words, group });
      }
      vi.advanceTimersByTime(end - (Date.now() - start));
      return { shown, tracker };
    }

    it("npx -c 'sleep 2': shows Node.js, as the host reports it, then `npm` and `npm exec`", () => {
      // Measured through the real host on macOS (live_programs3.py).
      const { shown, tracker } = replay(
        [
          [73, 1, ["node", "/opt/homebrew/opt/node/bin/npx", "-c", "sleep 2"]],
          [124, 1, ["npm", "", "", ""]],
          [174, 1, ["npm exec", "", "", ""]],
        ],
        2000,
      );
      expect(shown).toEqual([[73 + DWELL, "node"]]);
      expect(tracker.face).toBe("node");
    });

    it("npx @anthropic-ai/claude-code: shows Claude through the renames", () => {
      const { shown } = replay(
        [
          [
            73,
            1,
            ["node", "/opt/homebrew/bin/npx", "@anthropic-ai/claude-code"],
          ],
          [124, 1, ["npm", "", "", "", ""]],
          [174, 1, ["npm exec", "", "", "", ""]],
        ],
        5000,
      );
      expect(shown).toEqual([[73 + DWELL, "claude"]]);
    });

    it("keeps pi's logo when pi sets its process title", () => {
      const { shown, tracker } = replay(
        [
          [73, 1, ["node", "/x/bin/pi", "3000"]],
          [574, 1, ["- pi working", "", ""]],
          [1073, 1, ["| pi working", "", ""]],
        ],
        3000,
      );
      expect(shown).toEqual([[73 + DWELL, "pi"]]);
      expect(tracker.face).toBe("pi");
    });

    it("keeps the dwell of a waiting logo running through an argv of none", () => {
      const { inGroup, onChange, setTimeout } = track();
      inGroup(1, "node", "/x/bin/pi");
      vi.advanceTimersByTime(100);
      inGroup(1, "node-title");
      vi.advanceTimersByTime(DWELL - 100);
      expect(onChange).toHaveBeenCalledExactlyOnceWith("pi");
      expect(setTimeout).toHaveBeenCalledOnce();
    });

    it("lets a logo give way to another logo in the same group", () => {
      const { inGroup, onChange } = track();
      inGroup(1, "node", "/x/bin/server.js");
      vi.advanceTimersByTime(DWELL);
      inGroup(1, "node", "/x/bin/codex");
      vi.advanceTimersByTime(DWELL);
      expect(onChange.mock.calls).toEqual([["node"], ["openai"]]);
    });

    it("still drops the logo at once for the shell and for a new group of none", () => {
      const { inGroup, shell, tracker } = track();
      inGroup(1, "node", "/x/bin/pi");
      vi.advanceTimersByTime(DWELL);
      inGroup(1, "- pi working");
      expect(tracker.face).toBe("pi");
      shell();
      expect(tracker.face).toBeNull();
      inGroup(1, "node", "/x/bin/pi");
      vi.advanceTimersByTime(DWELL);
      inGroup(2, "- pi working");
      expect(tracker.face).toBeNull();
    });

    it("reads a line without a group number as a group of its own", () => {
      const { argv, tracker } = track();
      argv("node", "/x/bin/pi");
      vi.advanceTimersByTime(DWELL);
      argv("- pi working");
      expect(tracker.face).toBeNull();
    });

    it.each([[["bash"]], [["-zsh"]], [["/bin/sh"]], [["sh", "/x/launcher"]]])(
      "drops the logo at once when the program execs a shell in its group: %j",
      (words) => {
        const { inGroup, tracker } = track();
        inGroup(1, "node", "/x/launch.js");
        vi.advanceTimersByTime(DWELL);
        expect(tracker.face).toBe("node");
        inGroup(1, ...words);
        expect(tracker.face).toBeNull();
      },
    );

    it("drops a waiting logo for a shell in its group", () => {
      const { inGroup, onChange } = track();
      inGroup(1, "node", "/x/launch.js");
      vi.advanceTimersByTime(100);
      inGroup(1, "bash");
      expect(vi.getTimerCount()).toBe(0);
      vi.runAllTimers();
      expect(onChange).not.toHaveBeenCalled();
    });

    it("shows no logo under a name's group that became a shell", () => {
      const { inGroup, tracker } = track();
      inGroup(1, "node", "/x/launch.js");
      vi.advanceTimersByTime(DWELL);
      tracker.reported("claude");
      expect(tracker.face).toBe("claude");
      inGroup(1, "bash");
      expect(tracker.face).toBeNull();
    });
  });

  describe("what a program names itself by", () => {
    it("shows at once, over the program found, and the program found again without it", () => {
      const { inGroup, onChange, tracker } = track();
      inGroup(1, "tmux");
      vi.advanceTimersByTime(DWELL);
      onChange.mockClear();
      tracker.reported("claude");
      expect(onChange).toHaveBeenLastCalledWith("claude");
      expect(tracker.face).toBe("claude");
      tracker.reported(null);
      expect(onChange).toHaveBeenLastCalledWith("tmux");
      expect(onChange).toHaveBeenCalledTimes(2);
    });

    it("goes when the shell is back, and a status announced after the shell's line never shows it", () => {
      // tracker-probe.ts 1: `state=done:app=claude` and the exit in one frame.
      const { inGroup, shell, tracker } = track();
      inGroup(1, "claude");
      vi.advanceTimersByTime(DWELL);
      tracker.reported("claude");
      shell();
      expect(tracker.face).toBeNull();
      tracker.reported("claude");
      expect(tracker.face).toBeNull();
      vi.runAllTimers();
      expect(tracker.face).toBeNull();
    });

    it("never shows under a nested shell, even when announced there", () => {
      // tracker-probe-2.ts B: the lines the real proxy wrote.
      const { inGroup, tracker } = track();
      inGroup(1, "bash", "--norc", "--noprofile");
      inGroup(2, "node", "/x/bin/codex");
      vi.advanceTimersByTime(DWELL);
      tracker.reported("codex");
      expect(tracker.face).toBe("openai");
      inGroup(1, "bash", "--norc", "--noprofile");
      expect(tracker.face).toBeNull();
      tracker.reported("codex");
      expect(tracker.face).toBeNull();
    });

    it.each([
      ["bash"],
      ["-zsh"],
      ["/bin/zsh"],
      ["fish"],
      ["sh"],
      ["dash"],
      ["ksh"],
      ["mksh"],
      ["tcsh"],
      ["csh"],
      ["nu"],
      ["pwsh"],
      ["powershell"],
      ["xonsh"],
      ["elvish"],
    ])("takes %s in a group of its own for a shell", (name) => {
      const { inGroup, tracker } = track();
      inGroup(1, "node", "/x/agent.js");
      tracker.reported("claude");
      inGroup(2, name);
      tracker.reported("claude");
      expect(tracker.face).toBeNull();
    });

    it("shows again when the same job comes back with fg, before its logo's dwell", () => {
      // tracker-probe.ts 3: a program known only by what it names itself.
      const { inGroup, shell, tracker } = track();
      inGroup(1, "node", "./my-agent.js");
      vi.advanceTimersByTime(DWELL);
      tracker.reported("claude");
      expect(tracker.face).toBe("claude");
      shell();
      expect(tracker.face).toBeNull();
      inGroup(1, "node", "./my-agent.js");
      expect(tracker.face).toBe("claude");
      vi.runAllTimers();
      expect(tracker.face).toBe("claude");
    });

    it("goes for a new program in a new group, unless that one names itself too", () => {
      const { inGroup, shell, tracker } = track();
      inGroup(1, "node", "./my-agent.js");
      tracker.reported("claude");
      shell();
      inGroup(2, "htop");
      vi.advanceTimersByTime(DWELL);
      expect(tracker.face).toBe("htop");
      tracker.reported("codex");
      expect(tracker.face).toBe("openai");
    });

    it("belongs to the first group the host reports when it was said before any line", () => {
      const { inGroup, tracker } = track();
      tracker.reported("claude");
      expect(tracker.face).toBe("claude");
      inGroup(1, "ssh", "host");
      expect(tracker.face).toBe("claude");
      inGroup(2, "htop");
      expect(tracker.face).toBeNull();
      inGroup(1, "ssh", "host");
      expect(tracker.face).toBe("claude");
    });

    it("goes when the host's first line is the shell's", () => {
      const { shell, tracker } = track();
      tracker.reported("claude");
      shell();
      expect(tracker.face).toBeNull();
    });

    it("binds to the shell when said after the shell's line and before its program's, and shows from its next status (a limit)", () => {
      const { inGroup, shell, tracker } = track();
      inGroup(1, "vim");
      shell();
      // A program that names itself within its first ~50 ms, before the host
      // has read it.
      tracker.reported("claude");
      inGroup(2, "./fast-agent");
      expect(tracker.face).toBeNull();
      tracker.reported("claude");
      expect(tracker.face).toBe("claude");
    });

    describe("heard before it is announced", () => {
      it("belongs to the group in front when it was heard, not when it is announced", () => {
        // REVIEWPROBE-1: `agent; sleep 100`, the agent's Done flushed late.
        const { inGroup, tracker } = track();
        inGroup(1, "node", "./my-agent.js");
        vi.advanceTimersByTime(DWELL);
        tracker.heard();
        tracker.reported("claude");
        expect(tracker.face).toBe("claude");
        tracker.heard();
        inGroup(2, "sleep", "100");
        tracker.reported("claude");
        expect(tracker.face).toBeNull();
        // Its own job again, with fg.
        inGroup(1, "node", "./my-agent.js");
        expect(tracker.face).toBe("claude");
      });

      it("is the first group's when heard before the host's first line and announced after it", () => {
        const { inGroup, tracker } = track();
        tracker.heard();
        inGroup(1, "ssh", "host");
        inGroup(2, "htop");
        tracker.reported("claude");
        expect(tracker.face).toBeNull();
        inGroup(1, "ssh", "host");
        expect(tracker.face).toBe("claude");
      });

      it("goes with the front of now when nothing was heard since the last announcement", () => {
        // Program icon turned on again: the view announces what it kept.
        const { inGroup, tracker } = track();
        inGroup(1, "node", "a.js");
        tracker.heard();
        tracker.reported("claude");
        inGroup(2, "node", "b.js");
        tracker.reported("codex");
        expect(tracker.face).toBe("openai");
      });

      it("is forgotten at a reset", () => {
        const { inGroup, tracker } = track();
        inGroup(1, "node", "a.js");
        tracker.heard();
        tracker.reset();
        inGroup(3, "node", "b.js");
        tracker.reported("claude");
        expect(tracker.face).toBe("claude");
      });

      it("does nothing once disposed", () => {
        const { inGroup, onChange, tracker } = track();
        inGroup(1, "node", "a.js");
        tracker.dispose();
        tracker.heard();
        tracker.reported("claude");
        expect(onChange).not.toHaveBeenCalled();
        expect(tracker.face).toBeNull();
      });
    });

    /*
     * The two limits below follow from the late status above: a status that
     * is parsed after the shell's line cannot be told from one the shell's
     * own process says, so neither shows. The README states both.
     */
    it("never shows for `exec <agent>` typed at a prompt after an earlier program (a limit)", () => {
      // tracker-probe-r.ts 2: the agent is the shell's process.
      const { inGroup, shell, tracker } = track();
      inGroup(1, "htop");
      vi.advanceTimersByTime(DWELL);
      shell();
      tracker.reported("claude");
      expect(tracker.face).toBeNull();
      tracker.reported("claude");
      expect(tracker.face).toBeNull();
    });

    it("shows for an agent that is the profile's executable until a child of its own held the foreground (a limit)", () => {
      // tracker-probe-r.ts 1: the host calls the agent the shell.
      const { inGroup, shell, tracker } = track();
      tracker.reported("claude");
      expect(tracker.face).toBe("claude");
      inGroup(1, "vim", "/tmp/x");
      vi.advanceTimersByTime(DWELL);
      shell();
      tracker.reported("claude");
      expect(tracker.face).toBeNull();
    });

    it("shows for a program the host cannot read, which is no shell", () => {
      const { inGroup, tracker } = track();
      inGroup(1, "vim");
      vi.advanceTimersByTime(DWELL);
      // `sudo agent` on macOS: the group's number, no argv.
      inGroup(2);
      expect(tracker.face).toBeNull();
      tracker.reported("claude");
      expect(tracker.face).toBe("claude");
    });

    it("keeps over a program of no logo in the same group", () => {
      const { inGroup, tracker } = track();
      inGroup(1, "ssh", "host");
      tracker.reported("claude");
      inGroup(1, "ssh", "-t", "host");
      expect(tracker.face).toBe("claude");
    });

    it("leaves the program found for an app the table does not know", () => {
      const { inGroup, onChange, tracker } = track();
      inGroup(1, "htop");
      vi.advanceTimersByTime(DWELL);
      onChange.mockClear();
      tracker.reported("nope");
      expect(tracker.face).toBe("htop");
      expect(onChange).not.toHaveBeenCalled();
    });

    it("goes at a reset, until it is said again", () => {
      const { inGroup, tracker } = track();
      inGroup(1, "node", "x.js");
      tracker.reported("codex");
      expect(tracker.face).toBe("openai");
      tracker.reset();
      expect(tracker.face).toBeNull();
      tracker.reported("codex");
      expect(tracker.face).toBe("openai");
    });
  });

  describe("a new prompt", () => {
    it("drops what a program named itself by where the host never reported (Windows)", () => {
      // tracker-probe-2.ts C: only the status speaks.
      const { onChange, tracker } = track();
      tracker.reported("codex");
      expect(tracker.face).toBe("openai");
      expect(tracker.prompted()).toBe(true);
      expect(tracker.face).toBeNull();
      expect(onChange.mock.calls).toEqual([["openai"], [null]]);
      tracker.reported("codex");
      expect(tracker.face).toBe("openai");
    });

    it("keeps it where the host reports: a suspended job keeps its name for fg", () => {
      const { inGroup, shell, tracker } = track();
      inGroup(1, "node", "./my-agent.js");
      tracker.reported("claude");
      shell();
      expect(tracker.prompted()).toBe(false);
      inGroup(1, "node", "./my-agent.js");
      expect(tracker.face).toBe("claude");
    });

    it("says there is nothing to keep when nothing was named", () => {
      const { inGroup, tracker } = track();
      expect(tracker.prompted()).toBe(true);
      inGroup(1, "vim");
      expect(tracker.prompted()).toBe(true);
    });

    it("leaves the program found", () => {
      const { inGroup, tracker } = track();
      inGroup(1, "htop");
      vi.advanceTimersByTime(DWELL);
      tracker.prompted();
      expect(tracker.face).toBe("htop");
    });

    it.each([
      ["in a numbered group", true],
      ["on a line without a number", false],
    ])(
      "drops the name after the wait under a program that is no shell (ssh), %s",
      (_, numbered) => {
        const { argv, inGroup, tracker } = track();
        if (numbered) {
          inGroup(1, "ssh", "h");
        } else {
          argv("ssh", "h");
        }
        tracker.heard();
        tracker.reported("claude");
        expect(tracker.prompted()).toBe(false);
        expect(tracker.face).toBe("claude");
        vi.advanceTimersByTime(WAIT - 1);
        expect(tracker.face).toBe("claude");
        vi.advanceTimersByTime(1);
        expect(tracker.face).toBeNull();
        // Its next status names it again.
        tracker.reported("claude");
        expect(tracker.face).toBe("claude");
      },
    );

    it("shows the front's own logo after the drop", () => {
      const { inGroup, tracker } = track();
      inGroup(1, "tmux");
      vi.advanceTimersByTime(DWELL);
      tracker.reported("claude");
      expect(tracker.face).toBe("claude");
      expect(tracker.prompted()).toBe(false);
      vi.advanceTimersByTime(WAIT);
      expect(tracker.face).toBe("tmux");
    });

    it("keeps the name when a shell's line follows the prompt", () => {
      // The terminal's own shell.
      const own = track();
      own.inGroup(1, "node", "./my-agent.js");
      own.tracker.reported("claude");
      expect(own.tracker.prompted()).toBe(false);
      own.shell();
      expect(own.tracker.face).toBeNull();
      vi.runAllTimers();
      own.inGroup(1, "node", "./my-agent.js");
      expect(own.tracker.face).toBe("claude");
      // A nested shell.
      const nested = track();
      nested.inGroup(1, "bash");
      nested.inGroup(2, "node", "./my-agent.js");
      nested.tracker.reported("claude");
      expect(nested.tracker.prompted()).toBe(false);
      nested.inGroup(1, "bash");
      expect(nested.tracker.face).toBeNull();
      vi.runAllTimers();
      nested.inGroup(2, "node", "./my-agent.js");
      expect(nested.tracker.face).toBe("claude");
    });

    it("a line of the same group does not stop the drop", () => {
      const { inGroup, tracker } = track();
      inGroup(1, "ssh", "h");
      tracker.reported("claude");
      tracker.prompted();
      vi.advanceTimersByTime(WAIT - 100);
      inGroup(1, "ssh", "-t", "h");
      expect(tracker.face).toBe("claude");
      vi.advanceTimersByTime(100);
      expect(tracker.face).toBeNull();
    });

    it("a status inside the wait does", () => {
      const { inGroup, tracker } = track();
      inGroup(1, "ssh", "h");
      tracker.reported("claude");
      tracker.prompted();
      vi.advanceTimersByTime(WAIT - 1);
      tracker.heard();
      tracker.reported("claude");
      expect(vi.getTimerCount()).toBe(0);
      vi.runAllTimers();
      expect(tracker.face).toBe("claude");
    });

    it("reset and dispose stop the timer", () => {
      for (const stop of ["reset", "dispose"] as const) {
        const { inGroup, onChange, tracker } = track();
        inGroup(1, "ssh", "h");
        tracker.reported("claude");
        expect(tracker.prompted()).toBe(false);
        expect(vi.getTimerCount(), stop).toBe(1);
        tracker[stop]();
        expect(vi.getTimerCount(), stop).toBe(0);
        onChange.mockClear();
        vi.runAllTimers();
        expect(onChange, stop).not.toHaveBeenCalled();
      }
    });

    it("keeps a name of another group than the one in front", () => {
      // A job suspended under the shell, then ssh in front with its own prompt.
      const { inGroup, shell, tracker } = track();
      inGroup(1, "node", "./my-agent.js");
      tracker.reported("claude");
      shell();
      inGroup(2, "ssh", "h");
      expect(tracker.prompted()).toBe(false);
      vi.runAllTimers();
      inGroup(1, "node", "./my-agent.js");
      expect(tracker.face).toBe("claude");
    });
  });

  describe("handed to the next tracker", () => {
    it("tells the host's number of the name's group, null before any line, and nothing where no number holds it", () => {
      const { argv, inGroup, shell, tracker } = track();
      // No name.
      expect(tracker.nameGroup).toBeUndefined();
      tracker.reported("claude");
      expect(tracker.nameGroup).toBeNull();
      inGroup(3, "node", "x.js");
      expect(tracker.nameGroup).toBe(3);
      // The shell.
      shell();
      tracker.reported("claude");
      expect(tracker.nameGroup).toBeUndefined();
      // A line without a number.
      argv("node", "x.js");
      tracker.reported("claude");
      expect(tracker.nameGroup).toBeUndefined();
      // During the wait.
      inGroup(4, "ssh", "h");
      tracker.reported("claude");
      expect(tracker.nameGroup).toBe(4);
      expect(tracker.prompted()).toBe(false);
      expect(tracker.nameGroup).toBeUndefined();
      vi.runAllTimers();
      expect(tracker.nameGroup).toBeUndefined();
    });

    it("`resume` with a group shows the name only when that group is in front", () => {
      const { inGroup, tracker } = track();
      tracker.resume("claude", 1);
      expect(tracker.face).toBeNull();
      inGroup(2, "htop");
      vi.advanceTimersByTime(DWELL);
      expect(tracker.face).toBe("htop");
      inGroup(1, "node", "x");
      expect(tracker.face).toBe("claude");
    });

    it("`resume` without a group shows at once and binds to the first line", () => {
      const { inGroup, tracker } = track();
      tracker.resume("claude", null);
      expect(tracker.face).toBe("claude");
      inGroup(1, "ssh", "h");
      expect(tracker.face).toBe("claude");
      expect(tracker.nameGroup).toBe(1);
      inGroup(2, "htop");
      expect(tracker.face).toBeNull();
      inGroup(1, "ssh", "h");
      expect(tracker.face).toBe("claude");
    });

    it("`resume` of an unknown app or null names nothing", () => {
      for (const [app, group] of [
        ["nope", null],
        ["nope", 1],
        [null, null],
        [null, 1],
      ] as const) {
        const { inGroup, onChange, tracker } = track();
        tracker.resume(app, group);
        expect(tracker.face).toBeNull();
        expect(tracker.nameGroup).toBeUndefined();
        inGroup(1, "node", "x");
        expect(tracker.face).toBeNull();
        expect(onChange).not.toHaveBeenCalled();
      }
    });
  });

  it("forgets everything at a reset, the waiting program and the group too", () => {
    const { clearTimeout, inGroup, onChange, tracker } = track();
    inGroup(1, "nvim");
    vi.advanceTimersByTime(DWELL);
    inGroup(2, "lazygit");
    tracker.reset();
    expect(clearTimeout).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenLastCalledWith(null);
    vi.runAllTimers();
    expect(tracker.face).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    // The next terminal's first group is new to it, whatever its number.
    tracker.reported("claude");
    inGroup(2, "x");
    expect(tracker.face).toBe("claude");
  });

  it("forgets the group at a reset: a name said next goes with the new host's first group", () => {
    const { inGroup, tracker } = track();
    inGroup(1, "nvim");
    vi.advanceTimersByTime(DWELL);
    tracker.reset();
    // Kept, group 1 would own the name, and group 3 would not show it.
    tracker.reported("claude");
    inGroup(3, "node", "agent.js");
    expect(tracker.face).toBe("claude");
  });

  it("forgets a nested shell at a reset: a name said next shows at once", () => {
    const { inGroup, tracker } = track();
    inGroup(1, "bash", "--norc");
    tracker.reset();
    // Kept, the nested shell in front would hide it.
    tracker.reported("claude");
    expect(tracker.face).toBe("claude");
  });

  it("cancels its timer when disposed, and does nothing afterwards", () => {
    const { clearTimeout, inGroup, onChange, setTimeout, tracker } = track();
    inGroup(1, "claude");
    expect(vi.getTimerCount()).toBe(1);
    tracker.dispose();
    expect(clearTimeout).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    inGroup(2, "nvim");
    tracker.reported("codex");
    expect(tracker.prompted()).toBe(true);
    tracker.reset();
    vi.runAllTimers();
    expect(onChange).not.toHaveBeenCalled();
    expect(setTimeout).toHaveBeenCalledOnce();
    expect(tracker.face).toBeNull();
  });

  it("ignores a timer that fires after it was replaced", () => {
    const callbacks: (() => void)[] = [],
      onChange = vi.fn<(face: TabFaceName | null) => void>(),
      tracker = new ProgramFaceTracker({
        // A timer that cannot be stopped: the callback still runs.
        clearTimeout: vi.fn(),
        onChange,
        setTimeout: (callback: () => void) => callbacks.push(callback),
      });
    tracker.detected({ argv: ["nvim"], group: 1 });
    tracker.detected({ argv: ["lazygit"], group: 2 });
    callbacks[0]?.();
    expect(onChange).not.toHaveBeenCalled();
    callbacks[1]?.();
    expect(onChange).toHaveBeenCalledExactlyOnceWith("lazygit");
  });
});
