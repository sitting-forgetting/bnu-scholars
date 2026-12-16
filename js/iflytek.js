/* 京师学林 · 讯飞接入（语音合成 / 语音听写 / 星火问答）
 * 纯前端直连讯飞开放平台：密钥读自 js/iflytek-config.js（window.IFLYTEK）。
 * 没有配置文件时（例如对外发布的副本）本文件所有入口自动失效，页面其余功能不受影响。 */
(function () {
  const CFG = window.IFLYTEK || null;
  const enc = new TextEncoder();

  function toB64(u8) {
    let s = "";
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  }
  const strB64 = s => toB64(enc.encode(s));
  function fromB64(b) {
    const bin = atob(b), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }

  // 讯飞 WebAPI 通用鉴权：hmac-sha256(APISecret, "host…date…GET path HTTP/1.1")
  async function authUrl(host, path) {
    const date = new Date().toUTCString();
    const origin = `host: ${host}\ndate: ${date}\nGET ${path} HTTP/1.1`;
    const key = await crypto.subtle.importKey("raw", enc.encode(CFG.apiSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = toB64(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(origin))));
    const authOrigin = `api_key="${CFG.apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${sig}"`;
    return `wss://${host}${path}?authorization=${encodeURIComponent(strB64(authOrigin))}&date=${encodeURIComponent(date)}&host=${encodeURIComponent(host)}`;
  }

  // 16k 单声道 16bit PCM → WAV blob，交给 <audio> 播放
  function pcmToWav(pcm, rate) {
    const buf = new ArrayBuffer(44 + pcm.length), v = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, "RIFF"); v.setUint32(4, 36 + pcm.length, true); w(8, "WAVE");
    w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, "data"); v.setUint32(40, pcm.length, true);
    new Uint8Array(buf, 44).set(pcm);
    return new Blob([buf], { type: "audio/wav" });
  }

  const IFLY = {
    get ready() { return Boolean(CFG && CFG.appId && CFG.apiKey && CFG.apiSecret && window.crypto && crypto.subtle && window.WebSocket); },
    get sparkReady() { return Boolean(CFG && CFG.sparkRelay); },

    /* ---- 语音合成（TTS）----
     * 返回 Promise<{ blob, url, revoke() }>；文本过长时分段请求，这里整段一次发。 */
    async tts(text, opts) {
      if (!IFLY.ready) throw new Error("未配置讯飞密钥");
      const o = opts || {};
      const clean = String(text || "").replace(/\s+/g, " ").trim().slice(0, 1200);
      if (!clean) throw new Error("没有可朗读的文字");
      const url = await authUrl("tts-api.xfyun.cn", "/v2/tts");
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(url);
        const pieces = [];
        let done = false;
        const fail = msg => { if (!done) { done = true; try { ws.close(); } catch (e) {} reject(new Error(msg)); } };
        ws.onopen = () => ws.send(JSON.stringify({
          common: { app_id: CFG.appId },
          business: Object.assign({ aue: "raw", auf: "audio/L16;rate=16000", vcn: o.vcn || "xiaoyan", tte: "UTF8", speed: o.speed || 50 }, o.business || {}),
          data: { status: 2, text: strB64(clean) },
        }));
        ws.onmessage = ev => {
          let d; try { d = JSON.parse(ev.data); } catch (e) { return; }
          if (d.code) { fail("讯飞语音合成 " + d.code + "：" + (d.message || "")); return; }
          if (d.data && d.data.audio) pieces.push(fromB64(d.data.audio));
          if (d.data && d.data.status === 2 && !done) {
            done = true; ws.close();
            let n = 0; pieces.forEach(p => { n += p.length; });
            const all = new Uint8Array(n); let off = 0;
            pieces.forEach(p => { all.set(p, off); off += p.length; });
            const blob = pcmToWav(all, 16000);
            const u = URL.createObjectURL(blob);
            resolve({ blob, url: u, revoke: () => URL.revokeObjectURL(u) });
          }
        };
        ws.onerror = () => fail("讯飞语音合成连接失败");
        ws.onclose = () => { if (!done) fail("讯飞语音合成连接中断"); };
      });
    },

    /* ---- 语音听写（IAT）----
     * 麦克风采集 → 16k PCM → websocket；静音 3 秒或 stop() 结束。
     * 返回 { stop() }；回调：onPartial(text) / onDone(text) / onError(err)。 */
    asr(cb) {
      const o = cb || {};
      const S = { stop: null };
      if (!IFLY.ready) { setTimeout(() => o.onError && o.onError(new Error("未配置讯飞密钥")), 0); return S; }
      let ws = null, ac = null, stream = null, proc = null, src = null;
      let seq = 0, text = "", ended = false;
      const cleanup = () => {
        try { if (proc) { proc.disconnect(); proc.onaudioprocess = null; } } catch (e) {}
        try { if (src) src.disconnect(); } catch (e) {}
        try { if (stream) stream.getTracks().forEach(t => t.stop()); } catch (e) {}
        try { if (ac && ac.state !== "closed") ac.close(); } catch (e) {}
        try { if (ws && ws.readyState <= 1) ws.close(); } catch (e) {}
      };
      const finish = (err) => {
        if (ended) return; ended = true; cleanup();
        if (err) o.onError && o.onError(err); else o.onDone && o.onDone(text);
      };

      authUrl("iat-api.xfyun.cn", "/v2/iat").then(url => {
        ws = new WebSocket(url);
        ws.onopen = async () => {
          try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
            ac = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
            src = ac.createMediaStreamSource(stream);
            proc = ac.createScriptProcessor(4096, 1, 1);
            proc.onaudioprocess = ev => {
              if (!ws || ws.readyState !== 1 || ended) return;
              const f = ev.inputBuffer.getChannelData(0);
              const pcm = new Int16Array(f.length);
              for (let i = 0; i < f.length; i++) {
                const v = Math.max(-1, Math.min(1, f[i]));
                pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
              }
              const b = toB64(new Uint8Array(pcm.buffer));
              const frame = seq === 0
                ? { common: { app_id: CFG.appId },
                    business: { language: "zh_cn", domain: "iat", accent: "mandarin", vad_eos: 3000, ptt: 1 },
                    data: { status: 0, format: "audio/L16;rate=16000", encoding: "raw", audio: b } }
                : { data: { status: 1, format: "audio/L16;rate=16000", encoding: "raw", audio: b } };
              ws.send(JSON.stringify(frame)); seq++;
            };
            src.connect(proc); proc.connect(ac.destination);
          } catch (e) { finish(new Error("麦克风不可用：" + (e && e.message ? e.message : e))); }
        };
        ws.onmessage = ev => {
          let d; try { d = JSON.parse(ev.data); } catch (e) { return; }
          if (d.code) { finish(new Error("讯飞语音听写 " + d.code + "：" + (d.message || ""))); return; }
          const r = d.data && d.data.result;
          if (r && r.ws) {
            r.ws.forEach(x => { if (x.cw && x.cw[0] && x.cw[0].w) text += x.cw[0].w; });
            o.onPartial && o.onPartial(text);
          }
          if (d.data && d.data.status === 2) finish(null);
        };
        ws.onerror = () => finish(new Error("讯飞语音听写连接失败"));
        ws.onclose = () => { if (!ended && seq === 0) finish(new Error("讯飞语音听写连接被拒")); };
      }).catch(e => finish(e));

      S.stop = () => {
        if (ended) return;
        if (ws && ws.readyState === 1 && seq > 0) {
          try { ws.send(JSON.stringify({ data: { status: 2, format: "audio/L16;rate=16000", encoding: "raw", audio: "" } })); } catch (e) {}
          setTimeout(() => finish(text ? null : new Error("没听清，再说一次")), 900);
        } else {
          finish(text ? null : new Error("没听清，再说一次"));
        }
      };
      return S;
    },

    /* ---- 星火大模型（OpenAI 兼容接口）----
     * question 为原话，context 为由本地世表检索出的资料片段。只让模型依据资料作答。 */
    async askSpark(question, context) {
      if (!CFG || !CFG.sparkRelay) throw new Error("未配置星火中转地址");
      // 星火网关不返回跨域头，浏览器不能直连；由本地 server/spark-relay.js 转发（同源或 localhost 均可）
      let r;
      try {
        r = await fetch(CFG.sparkRelay, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question, context }),
        });
      } catch (e) {
        throw new Error("连不上本地中转：请先在项目根目录运行 node server/spark-relay.js");
      }
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || j.error) {
        const e = (j && j.error) || {};
        throw new Error(e.message || ("星火接口 " + r.status));
      }
      return String(j.answer || "").trim();
    },
  };

  window.IFLY = IFLY;
})();