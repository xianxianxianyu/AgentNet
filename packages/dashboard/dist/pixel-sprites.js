(() => {
  const ARCHETYPES = {
    otto_exec: {
      id: "otto_exec",
      label: "Otto Exec",
      skin: "#f2c6a0",
      skinShade: "#d9a47a",
      hair: "#2b2523",
      suit: "#1e293b",
      suitAccent: "#ff5a1f",
      shirt: "#f4f4f5",
      eyes: "#18181b",
      hat: "none",
    },
    jake_wizard: {
      id: "jake_wizard",
      label: "Jake Wizard",
      skin: "#f4cca8",
      skinShade: "#dba47b",
      hair: "#64748b",
      suit: "#262f59",
      suitAccent: "#60a5fa",
      shirt: "#c7d2fe",
      eyes: "#1e293b",
      hat: "wizard",
    },
    cyber_coder: {
      id: "cyber_coder",
      label: "Cyber Coder",
      skin: "#e9bfa0",
      skinShade: "#c99674",
      hair: "#111827",
      suit: "#18181b",
      suitAccent: "#22c55e",
      shirt: "#1f2937",
      eyes: "#22c55e",
      hat: "visor",
    },
    sentinel_bot: {
      id: "sentinel_bot",
      label: "Sentinel",
      skin: "#cbd5e1",
      skinShade: "#94a3b8",
      hair: "#475569",
      suit: "#1e293b",
      suitAccent: "#f59e0b",
      shirt: "#334155",
      eyes: "#38bdf8",
      hat: "antenna",
    },
  };

  function toGrayscale(hex) {
    const clean = String(hex || "#71717a").replace("#", "");
    const n = parseInt(clean.length === 3 ? clean.replace(/(.)/g, "$1$1") : clean, 16);
    if (!Number.isFinite(n)) return "#71717a";
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    const lum = Math.round(r * 0.299 + g * 0.587 + b * 0.114);
    const v = lum.toString(16).padStart(2, "0");
    return `#${v}${v}${v}`;
  }

  function makeDrawPx(ctx, scale, monochrome) {
    return (gx, gy, w, h, color) => {
      ctx.fillStyle = monochrome ? toGrayscale(color) : color;
      ctx.fillRect(
        Math.round(gx * scale),
        Math.round(gy * scale),
        Math.max(1, Math.round(w * scale)),
        Math.max(1, Math.round(h * scale)),
      );
    };
  }

  function renderAvatar(canvas, opts = {}) {
    if (!canvas || typeof canvas.getContext !== "function") return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const w = canvas.width || 64;
    const h = canvas.height || 64;
    const scale = w / 20;
    const arch = ARCHETYPES[opts.archetype] || ARCHETYPES.otto_exec;
    const state = String(opts.state || "IDLE").toUpperCase();
    const activeTool = String(opts.activeTool || "").toLowerCase();
    const frame = Number(opts.frame || 0);
    const monochrome = state === "PAUSED";
    const px = makeDrawPx(ctx, scale, monochrome);

    ctx.clearRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = false;

    // Subtle dark bento tile glow ring behind sprite
    const ringColor =
      state === "NEEDS_APPROVAL"
        ? "#ff5a1f"
        : state === "WORKING"
        ? "#22c55e"
        : state === "PAUSED"
        ? "#52525b"
        : "#3f3f46";
    ctx.fillStyle = "rgba(255,255,255,0.03)";
    ctx.fillRect(scale * 1, scale * 1, scale * 18, scale * 18);
    ctx.strokeStyle = ringColor;
    ctx.lineWidth = Math.max(1, Math.floor(scale * 0.45));
    ctx.strokeRect(scale * 0.6, scale * 0.6, scale * 18.8, scale * 18.8);

    const bob = state === "IDLE" ? (frame % 4 < 2 ? 0 : 0.45) : state === "WORKING" ? (frame % 2 === 0 ? 0 : -0.35) : 0;
    const y0 = 2 + bob;

    // Head / Hat Layer
    if (arch.hat === "wizard") {
      px(8, y0 - 1, 4, 1, arch.suitAccent);
      px(7, y0, 6, 1, arch.suit);
      px(5, y0 + 1, 10, 1, arch.suitAccent);
    } else if (arch.hat === "antenna") {
      px(9.5, y0 - 1, 1, 2, "#94a3b8");
      px(9, y0 - 1.4, 2, 1, frame % 2 === 0 ? arch.suitAccent : "#ef4444");
      px(6, y0 + 1, 8, 1, arch.hair);
    } else if (arch.hat === "visor") {
      px(6, y0 + 1, 8, 2, arch.hair);
    } else {
      px(6, y0 + 1, 8, 2, arch.hair);
      px(5, y0 + 2, 1, 2, arch.hair);
      px(14, y0 + 2, 1, 2, arch.hair);
    }

    // Face
    px(6, y0 + 2, 8, 6, arch.skin);
    px(6, y0 + 7, 8, 1, arch.skinShade);

    // Eyes
    if (state === "PAUSED") {
      // Closed sleeping eyes
      px(7, y0 + 4.5, 2, 0.9, "#27272a");
      px(11, y0 + 4.5, 2, 0.9, "#27272a");
    } else if (arch.hat === "visor") {
      px(6.5, y0 + 3.8, 7, 1.8, "#052e16");
      px(7.2, y0 + 4.2, 2.2, 1, arch.eyes);
      px(10.8, y0 + 4.2, 2.2, 1, frame % 6 === 0 ? "#ffffff" : arch.eyes);
    } else {
      const blink = state === "IDLE" && frame % 8 === 7;
      px(7.5, y0 + (blink ? 4.5 : 4), 1.5, blink ? 0.8 : 1.5, arch.eyes);
      px(11, y0 + (blink ? 4.5 : 4), 1.5, blink ? 0.8 : 1.5, arch.eyes);
    }

    // Torso / Jacket & Tie / Trim
    px(5, y0 + 8, 10, 6, arch.suit);
    px(8, y0 + 8, 4, 5, arch.shirt);
    px(9.3, y0 + 8.5, 1.4, 3.8, arch.suitAccent);

    // Legs / Base shadow
    px(6, y0 + 14, 3, 2, "#0f172a");
    px(11, y0 + 14, 3, 2, "#0f172a");

    // Pose Overlays (8 explicit poses)
    if (state === "PAUSED") {
      // Arms down resting
      px(3.5, y0 + 8.5, 1.5, 4, arch.suit);
      px(15, y0 + 8.5, 1.5, 4, arch.suit);
      // Rising pixel Zzz top-right
      const zShift = frame % 3;
      px(15, 2.2 - zShift * 0.4, 2.6, 0.8, "#a1a1aa");
      px(16, 3.0 - zShift * 0.4, 1.2, 0.8, "#a1a1aa");
      px(15, 3.8 - zShift * 0.4, 2.6, 0.8, "#a1a1aa");
      return;
    }

    if (state === "NEEDS_APPROVAL") {
      // Scratching head arm + floating exclamation mark
      px(3, y0 + 5, 2, 4, arch.suit);
      px(4.5, y0 + 3, 2, 2, arch.skin);
      px(15, y0 + 9, 1.8, 3.5, arch.suit);
      const bounce = frame % 2 === 0 ? 0 : -0.7;
      px(15.8, 1.5 + bounce, 1.8, 3.2, "#ff5a1f");
      px(15.8, 5.4 + bounce, 1.8, 1.3, "#ff5a1f");
      return;
    }

    if (state === "WORKING" && activeTool === "terminal") {
      // Typing arms + glowing dark laptop
      const keyBob = frame % 2 === 0 ? 0 : -0.6;
      px(3.5, y0 + 9 + keyBob, 2, 3, arch.skin);
      px(14.5, y0 + 9 - keyBob, 2, 3, arch.skin);
      px(5, 13, 10, 4, "#09090b");
      px(5.5, 13.4, 9, 2.8, "#064e3b");
      px(6.5, 14.2, frame % 2 === 0 ? 3 : 5, 0.9, "#22c55e");
      px(10.5, 15.2, 2.5, 0.8, "#60a5fa");
      return;
    }

    if (state === "WORKING" && activeTool === "browser") {
      // Holding two crisp pixel webpage sheets left & right
      const scanOffset = frame % 2 === 0 ? 0 : 0.6;
      px(1.5, y0 + 6, 4.5, 6, "#f4f4f5");
      px(2, y0 + 7, 3.5, 1, "#3b82f6");
      px(2, y0 + 9 + scanOffset, 3, 0.8, "#64748b");
      px(14, y0 + 6, 4.5, 6, "#f4f4f5");
      px(14.5, y0 + 7, 3.5, 1, "#22c55e");
      px(14.5, y0 + 9 + scanOffset, 3, 0.8, "#64748b");
      return;
    }

    if (state === "WORKING" && activeTool === "exchange") {
      // Holding pixel mail envelope / routing packet with emerald pulse
      const envY = y0 + 10 + (frame % 2 === 0 ? 0 : -0.5);
      px(6, envY, 8, 5, "#f4f4f5");
      px(6.5, envY + 0.6, 7, 0.9, "#60a5fa");
      px(9, envY + 2, 2, 1.5, frame % 2 === 0 ? "#22c55e" : "#ff5a1f");
      return;
    }

    if (state === "WORKING" && activeTool === "vault") {
      // Holding glowing memory orb / wizard recall beacon
      px(14, y0 + 5, 1.4, 9, "#a16207");
      px(13.2, y0 + 3, 3, 3, frame % 2 === 0 ? "#60a5fa" : "#22d3ee");
      px(14, y0 + 3.8, 1.4, 1.4, "#ffffff");
      px(3.5, y0 + 9, 1.8, 3.5, arch.suit);
      return;
    }

    if (state === "WORKING" && (activeTool === "layerfs" || activeTool === "ledger")) {
      // Floating golden pixel CoW blocks / credit tokens
      const floatOff = frame % 2 === 0 ? 0 : -0.7;
      px(1.5, y0 + 6 + floatOff, 3, 3, "#f59e0b");
      px(2, y0 + 6.5 + floatOff, 2, 1, "#fef08a");
      px(15.5, y0 + 7 - floatOff, 3, 3, activeTool === "layerfs" ? "#fbbf24" : "#22c55e");
      px(16, y0 + 7.5 - floatOff, 2, 1, "#ffffff");
      px(4, y0 + 9, 2, 3, arch.suit);
      px(14, y0 + 9, 2, 3, arch.suit);
      return;
    }

    // Default IDLE or generic WORKING arms
    px(3.5, y0 + 8.5, 1.5, 4, arch.suit);
    px(3.5, y0 + 12.2, 1.5, 1.2, arch.skin);
    px(15, y0 + 8.5, 1.5, 4, arch.suit);
    px(15, y0 + 12.2, 1.5, 1.2, arch.skin);
  }

  window.AgentNetPixelSprites = {
    ARCHETYPES,
    renderAvatar,
  };
})();
