/* 京师学林 · 可溯源混合 RAG 检索内核（浏览器与 Node 共用同一实现）
 *
 * 链路：用户问题 → 实体链接（人名/别名表）+ 元数据条件识别 → 混合向量嵌入检索
 *      （128 维 TF-IDF-LSA 潜在语义向量余弦相似度 + 稀疏 TF-IDF 词项向量余弦相似度）
 *      + 师承知识图谱扩展（多实体最短路径、单实体 1 跳师承邻域）
 *      → 按综合得分召回 Top-K 证据片段 → 本地抽取式组合答案（带 [编号]）+ 可选星火 RAG 生成。
 *
 * 说明：为避免浏览器下载几十 MB 神经模型导致加载缓慢，词项经确定性词表 + 领域同义概念映射
 *      构成 TF-IDF，再做离线随机化截断奇异值分解（SVD）降至 128 维；查询向量在浏览器端毫秒级算出。
 *      所有证据只来自已入库的师承边、学者简介与「已入库」作品记录；「待复核」题录不进语料。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.BNURag = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const DIM = 128;

  // 领域同义概念：把同义说法折叠到共享概念记号（可审计、不硬编码答案）
  const CONCEPTS = [
    ["c_school", ["拜师", "拜门", "师从", "受业", "从师", "跟.*学", "门下求学"]],
    ["c_dian", ["点书", "点注", "连点", "圈点", "点《说文", "点完"]],
    ["c_sw", ["说文解字", "说文", "大徐本"]],
    ["c_yy", ["音韵", "古韵", "声韵", "集韵", "古音"]],
    ["c_jiyun", ["集韵"]],
    ["c_edit", ["批改", "手批", "批注", "逐字改", "修改.*文章", "改作业"]],
    ["c_assist", ["助手", "协助整理", "代笔", "整理遗稿", "整理遗著", "学术助理"]],
    ["c_stu", ["学生", "弟子", "门下", "研究生", "硕博", "师徒"]],
    ["c_method", ["治学方法", "研究方法", "方法论", "基本功", "学风", "治学", "传统方法"]],
    ["c_wyl", ["文艺学", "文艺理论", "文学理论", "审美意识形态"]],
    ["c_xg", ["训诂", "训释", "释义"]],
    ["c_noyear", ["没.*年份", "没有.*年份", "无年份", "年份不详", "未注明年", "哪年.*不知道"]],
    ["c_memoir", ["回忆转述", "听说", "口述", "转述", "传闻", "记不准"]],
    ["c_postdoc", ["博士后"]],
    ["c_doctor", ["博士"]],
    ["c_master", ["硕士"]],
    ["c_influence", ["影响", "继承", "传下去", "传承", "薪传"]],
    ["c_paper", ["学位论文", "毕业论文", "博士论文", "硕士论文"]],
    ["c_work", ["代表作", "著作", "专著", "论文", "写过", "作品", "书名"]],
    ["c_schoolDept", ["中文系", "文学院", "研究所"]],
  ].map(([id, pats]) => ({ id, res: pats.map(p => new RegExp(p)) }));

  const STOP_BIGRAM = new Set(["的了", "的关", "什么", "怎么", "怎样", "哪些", "哪位", "谁的", "是谁", "请问", "一下", "哪些", "多少", "如何", "有没有", "是不是", "哪些"]);

  function normText(s) {
    return String(s == null ? "" : s)
      .toLowerCase()
      .replace(/[\u201c\u201d\u2018\u2019"'`「」『』【】\[\]（）()《》〈〉，。、；：？！—…·,.!?;:\s\-_/\\|]+/g, " ")
      .trim();
  }

  // 确定性哈希（FNV-1a 32 位），用于兜底未见词哈希或排序稳定化，不用于主词表编号
  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  // mulberry32 确定性伪随机（离线 SVD 采样，保证重跑结果完全一致）
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function buildEntities(lineage) {
    const map = new Map();
    (lineage.nodes || []).forEach(n => {
      if (n.name && n.name.length >= 2) map.set(n.name, { id: n.id, name: n.name, kind: n.kind });
    });
    const ALIASES = {
      "季刚": "黄侃", "黄季刚": "黄侃", "季刚先生": "黄侃",
      "炳麟": "章太炎", "章炳麟": "章太炎", "太炎先生": "章太炎", "太炎": "章太炎",
      "颖民": "陆宗达", "陆颖民": "陆宗达", "宗达先生": "陆宗达",
      "沙翁": "莎士比亚", // 通用跨称谓示例（本库通常无此人，查不到即自然不命中）
    };
    const idByName = {};
    map.forEach((v, k) => { idByName[k] = v.id; });
    Object.keys(ALIASES).forEach(al => {
      const target = ALIASES[al];
      if (idByName[target]) map.set(al, { id: idByName[target], name: target, alias: true, term: al });
    });
    const list = [...map.values()];
    list.sort((a, b) => b.term ? b.term.length - a.term.length : b.name.length - a.name.length);
    // 为每个实体准备匹配串（本名或别名原字串）
    list.forEach(e => { e.match = e.term || e.name; });
    return list.sort((a, b) => b.match.length - a.match.length);
  }

  // 从一段文本中抽取实体（最长优先、字符区间不重叠，避免「黄侃」和「季刚」重复计数同一人）
  function linkEntities(text, entities) {
    const q = String(text || "");
    const taken = new Array(q.length).fill(false);
    const found = [], usedIds = new Set();
    for (const e of entities) {
      let pos = q.indexOf(e.match);
      while (pos !== -1) {
        let ok = true;
        for (let i = pos; i < pos + e.match.length; i++) if (taken[i]) { ok = false; break; }
        if (ok && !usedIds.has(e.id)) {
          for (let i = pos; i < pos + e.match.length; i++) taken[i] = true;
          usedIds.add(e.id);
          found.push({ id: e.id, name: e.name, matched: e.match, pos });
          break;
        }
        pos = q.indexOf(e.match, pos + 1);
      }
    }
    found.sort((a, b) => a.pos - b.pos);
    return found.map(({ id, name }) => ({ id, name }));
  }

  // 基础词项切分：中文二字组 + 领域概念记号 + 英文/数字词 + 词典长词
  function rawTerms(text, extraDict) {
    const s = normText(text);
    const out = [];
    for (const c of CONCEPTS) {
      if (c.res.some(r => r.test(s))) out.push("@" + c.id);
    }
    const chunks = s.split(/\s+/).filter(Boolean);
    for (const ch of chunks) {
      const latin = ch.match(/[a-z0-9]+/g);
      if (latin) for (const w of latin) if (w.length >= 2) out.push("w:" + w);
      const cn = (ch.match(/[\u4e00-\u9fff]+/g) || []).join("");
      for (let i = 0; i + 2 <= cn.length; i++) {
        const bg = cn.slice(i, i + 2);
        if (!STOP_BIGRAM.has(bg)) out.push("b:" + bg);
      }
      if (extraDict && extraDict.length) {
        for (const word of extraDict) if (word && cn.includes(word)) out.push("d:" + word);
      }
    }
    return out;
  }

  function evidenceText(e) {
    const list = Array.isArray(e.evidence) ? e.evidence : (e.evidence ? [{ text: String(e.evidence), url: "" }] : []);
    return list.map(v => typeof v === "string" ? { text: v, url: "" } : { text: String(v.text || ""), url: v.url || "" }).filter(x => x.text);
  }

  function buildCorpus(input) {
    const lineage = input.lineage || {};
    const nodeById = {};
    (lineage.nodes || []).forEach(n => { nodeById[n.id] = n; });
    const bioById = {};
    ((input.scholars && input.scholars.scholars) || []).forEach(s => { bioById[s.id] = s; });
    ((input.scholars && input.scholars.masters) || []).forEach(s => { if (!bioById[s.id]) bioById[s.id] = s; });

    const entities = buildEntities(lineage);
    const nameDict = [...new Set((lineage.nodes || []).map(n => n.name).filter(n => n && n.length >= 2))];
    const docs = [];

    (lineage.edges || []).forEach((e, idx) => {
      const m = nodeById[e.mentor] || { name: e.mentor, id: e.mentor };
      const st = nodeById[e.student] || { name: e.student, id: e.student };
      const evs = evidenceText(e);
      const urlObj = evs.find(x => /^https?:\/\//.test(x.url)) || null;
      const segs = evs.slice(0, 4).map(x => ({ t: x.text.length > 380 ? x.text.slice(0, 380) + "…" : x.text, u: x.url || "" }));
      const quoteShort = segs.length ? segs.map(x => x.t).join("；").slice(0, 360) + (segs.map(x => x.t).join("；").length > 360 ? "…" : "") : "";
      const allQuote = segs.map(x => x.t).join(" ");
      const yearStr = e.year ? String(e.year) : "未注明年份（年份缺失）";
      const metaText = [
        m.name + "指导" + st.name, st.name + "师从" + m.name,
        "导师 " + m.name + " 学生 " + st.name, e.type || "受业", yearStr,
        e.strength || "", e.channel || "", allQuote,
      ].join(" ");
      docs.push({
        id: "e" + idx,
        type: "edge",
        edgeIdx: idx,
        mentorId: e.mentor, studentId: e.student,
        mentor: m.name, student: st.name,
        rel: e.type || "受业",
        year: e.year || null,
        strength: e.strength || "",
        channel: e.channel || "",
        meta: `${st.name}师从${m.name}（${e.type || "受业"}${e.year ? "·" + e.year : "·年份未载"}）`,
        quote: quoteShort,
        segs: segs,
        url: urlObj ? urlObj.url : "",
        sources: e.sources || [],
        entityIds: [e.mentor, e.student],
        title: `${m.name} → ${st.name}`,
        text: metaText,
      });
    });

    // 学者简介语料（为「某某研究什么/学术经历」类问题提供非边证据）
    (lineage.nodes || []).forEach(n => {
      const s = bioById[n.id];
      const interests = (s && s.interests) || [];
      const disc = (s && s.discipline) || n.discipline || "";
      const career = ((s && s.career) || []).slice(0, 5).map(c => (c.year || "") + (c.text || "")).join("；");
      const works = ((s && s.works) || []).slice(0, 6).map(w => "《" + String(w.title || "").replace(/[《》]/g, "") + "》").join("、");
      // 只有实质信息（方向/兴趣/著作/具体履历）的节点才生成简介块，避免「职称：教授」这类空壳稀释语料
      if (!disc && !interests.length && !career && !works) return;
      const bits = [];
      if (disc) bits.push("学科方向：" + disc);
      if (interests.length) bits.push("研究兴趣：" + interests.join("、"));
      if (n.title) bits.push("身份/职称：" + n.title);
      if (career) bits.push("经历：" + career);
      if (works) bits.push("代表著作：" + works);
      if (!bits.length) return;
      const full = bits.join("；");
      docs.push({
        id: "b" + n.id,
        type: "bio",
        nodeId: n.id,
        entityIds: [n.id],
        title: n.name + " · 学者简介",
        meta: [n.org || "北师大中文系", n.title || n.kind].filter(Boolean).join(" · "),
        quote: full.length > 300 ? full.slice(0, 300) + "…" : full,
        url: "",
        sources: ["学者库与先贤名师资料"],
        text: n.name + " " + n.name + " " + bits.join(" ") + (interests.length ? " 研究方向" : "") + (works ? " 著作 代表作" : ""),
      });
    });

    // 作品库：只把人工核验后状态为「已入库」的记录放进 RAG 语料，431 条「待复核」题录不作为回答证据
    const works = ((input.works && input.works.works) || []).filter(w => w.status === "已入库");
    works.forEach(w => {
      const authors = (w.authors || []).map(a => a.name).filter(Boolean);
      const aIds = (w.authors || []).map(a => a.id).filter(Boolean);
      const metaStr = `${authors.join("、")}著有《${w.title}》${w.year ? "（" + w.year + "）" : ""}${w.type ? " [" + w.type + "]" : ""}${w.publisher ? "，" + w.publisher + "出版" : ""}`;
      docs.push({
        id: "w" + w.wid,
        type: "work",
        entityIds: aIds,
        nodeId: aIds[0] || "",
        title: `《${w.title}》`,
        meta: `${authors.join("、")} · ${w.type || "著作"}${w.year ? " · " + w.year : ""}`,
        quote: metaStr,
        url: (w.urls || [])[0] || "",
        sources: w.sources || [],
        text: `${authors.join(" ")} 著 著作 代表作 《${w.title}》 ${w.title} ${w.type || ""} ${w.publisher || ""} ${metaStr}`,
      });
    });

    return { docs, entities, nameDict, worksIndexed: works.length, worksExcluded: ((input.works && input.works.works) || []).length - works.length, worksExtraIndexed: 0 };
  }

  // 论文著作补充索引语料：88 条「已入库」作品 + works_extra.js 中「官网直采」题录
  // 向量检索文本只放作者、题名、类型、角色与年份，避免原句摘录中的刊物名/他人姓名污染向量
  function buildWorksCorpus(input) {
    const lineage = input.lineage || {};
    const baseEntities = buildEntities(lineage);
    const entityIds = new Set(baseEntities.map(e => e.id));
    const nameSeen = new Set(baseEntities.map(e => e.match));
    const entities = baseEntities.slice();
    ((input.scholars && input.scholars.scholars) || []).forEach(s => {
      if (s.name && s.name.length >= 2 && !nameSeen.has(s.name)) {
        entities.push({ id: s.id, name: s.name, match: s.name, kind: "scholar" });
        nameSeen.add(s.name);
      }
    });
    entities.sort((a, b) => b.match.length - a.match.length);
    const nameDict = [...nameSeen];
    const docs = [];
    const mainWorks = (((input.works && input.works.works) || []).filter(w => w.status === "已入库"));
    mainWorks.forEach(w => {
      const authors = (w.authors || []).map(a => a.name).filter(Boolean);
      const aIds = (w.authors || []).map(a => a.id).filter(Boolean);
      const metaStr = `${authors.join("、")}著有《${w.title}》${w.year ? "（" + w.year + "）" : ""}${w.type ? " [" + w.type + "]" : ""}${w.publisher ? "，" + w.publisher + "出版" : ""}`;
      docs.push({
        id: "w" + w.wid, type: "work", trust: "已入库", extra: false,
        entityIds: aIds, nodeId: aIds[0] || "", year: w.year || null,
        title: `《${w.title}》`,
        meta: `${authors.join("、")} · ${w.type || "著作"}${w.year ? " · " + w.year : " · 年份未载"} · 已入库`,
        quote: metaStr, url: (w.urls || [])[0] || "",
        sources: w.sources || ["库内已入库作品记录"],
        text: `${authors.join(" ")} ${authors.join(" ")} 著 著作 论文 代表作 专著 《${w.title}》 ${w.title} ${w.type || ""} ${w.publisher || ""} ${(w.roles || []).join(" ")} ${w.year || ""}`,
      });
    });
    const extraWorks = ((input.worksExtra && input.worksExtra.works) || []).filter(w => w.status === "官网直采");
    extraWorks.forEach(w => {
      const authors = (w.authors || []).map(a => a.name).filter(Boolean);
      const aIds = (w.authors || []).map(a => a.id).filter(Boolean);
      const rolesStr = (w.roles || []).filter(r => r !== "著").join("、");
      docs.push({
        id: w.wid, type: "work", trust: "官网直采", extra: true,
        entityIds: aIds, nodeId: aIds[0] || "", year: w.year || null,
        title: `《${w.title}》`,
        meta: `${authors.join("、")} · ${w.type || "著作"}${rolesStr ? "（" + rolesStr + "）" : ""}${w.year ? " · " + w.year + "年" : " · 年份未载"} · 官网直采`,
        quote: w.quote || "", url: (w.urls || [])[0] || "",
        sources: [w.sourceName || "北师大文学院官网教师页"],
        text: `${authors.join(" ")} ${authors.join(" ")} ${w.extraKeyword || ""} 著 著作 论文 代表作 专著 《${w.title}》 ${w.title} ${w.type || ""} ${(w.roles || []).join(" ")} ${w.year || ""}`,
      });
    });
    return { docs, entities, nameDict, worksIndexed: mainWorks.length, worksExtraIndexed: extraWorks.length, worksExcluded: 0 };
  }

  function computeTfidf(tfLists, idf) {
    const vec = new Map();
    for (const [t, count] of tfLists) vec.set(t, count * idf.get(t));
    let norm = 0;
    for (const v of vec.values()) norm += v * v;
    norm = Math.sqrt(norm) || 1;
    const out = new Map();
    for (const [k, v] of vec) out.set(k, v / norm);
    return out;
  }

  // 构建可序列化的检索索引（Node 离线运行）
  function buildModel(corpus, opts) {
    const dim = (opts && opts.dim) || DIM;
    const maxVocab = (opts && opts.maxVocab) || 2000;
    const N = corpus.docs.length;
    const df = new Map();
    const tfMaps = corpus.docs.map(d => {
      const arr = rawTerms(d.text + " " + (d.title || ""), corpus.nameDict);
      const m = new Map();
      arr.forEach(t => m.set(t, (m.get(t) || 0) + 1));
      m.forEach((_, t) => df.set(t, (df.get(t) || 0) + 1));
      return m;
    });
    // 保留全部概念词、全部人名词项，其余按 DF（>=2 优先）与信息量截断
    const allTerms = [...df.keys()].filter(t => t.startsWith("@") || t.startsWith("d:") || (df.get(t) >= 2 || t.length > 3));
    allTerms.sort((a, b) => (df.get(b) - df.get(a)) || (fnv1a(a) - fnv1a(b)));
    const vocab = allTerms.slice(0, maxVocab);
    const tIndex = new Map(vocab.map((t, i) => [t, i]));
    const idfArr = new Array(vocab.length);
    vocab.forEach((t, i) => { idfArr[i] = Math.log(1 + N / (1 + df.get(t))) + 1; });

    // 稀疏行（TF-IDF 并做 L2 归一化）→ 稠密矩阵 A[N][M] 用于离线 SVD（N≈600, M≈2400，内存约 11MB）
    const M = vocab.length;
    const A = new Float64Array(N * M);
    corpus.docs.forEach((d, r) => {
      let norm = 0;
      const pairs = [];
      for (const [t, c] of tfMaps[r]) {
        const j = tIndex.get(t);
        if (j === undefined) continue;
        const w = (1 + Math.log(c)) * idfArr[j];
        pairs.push([j, w]); norm += w * w;
      }
      norm = Math.sqrt(norm) || 1;
      for (const [j, w] of pairs) A[r * M + j] = w / norm;
    });

    // 随机化截断 SVD：Y = A * Ω，做 4 轮幂迭代提高主子空间精度，再 QR、小矩阵 Jacobi 特征分解
    const k = dim, over = 8, l = Math.min(M, k + over);
    const rand = rng(20261224);
    const gauss = () => {
      const u = Math.max(1e-12, rand()), v = rand();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
    let Y = new Float64Array(N * l);
    for (let i = 0; i < N * l; i++) Y[i] = gauss();
    function mgsInPlace(mat, rows, cols) {
      for (let c = 0; c < cols; c++) {
        for (let p = 0; p < c; p++) {
          let dot = 0;
          for (let r = 0; r < rows; r++) dot += mat[r * cols + c] * mat[r * cols + p];
          for (let r = 0; r < rows; r++) mat[r * cols + c] -= dot * mat[r * cols + p];
        }
        let nrm = 0;
        for (let r = 0; r < rows; r++) nrm += mat[r * cols + c] * mat[r * cols + c];
        nrm = Math.sqrt(nrm);
        if (nrm < 1e-12) {
          for (let r = 0; r < rows; r++) mat[r * cols + c] = r === (c % rows) ? 1 : 0;
          nrm = 1;
        }
        for (let r = 0; r < rows; r++) mat[r * cols + c] /= nrm;
      }
    }
    function mgsRows(mat, numRows, rowLen) {
      for (let r = 0; r < numRows; r++) {
        for (let p = 0; p < r; p++) {
          let dot = 0;
          for (let j = 0; j < rowLen; j++) dot += mat[r * rowLen + j] * mat[p * rowLen + j];
          for (let j = 0; j < rowLen; j++) mat[r * rowLen + j] -= dot * mat[p * rowLen + j];
        }
        let nrm = 0;
        for (let j = 0; j < rowLen; j++) nrm += mat[r * rowLen + j] * mat[r * rowLen + j];
        nrm = Math.sqrt(nrm);
        if (nrm < 1e-12) {
          for (let j = 0; j < rowLen; j++) mat[r * rowLen + j] = j === r % rowLen ? 1 : 0;
          nrm = 1;
        }
        for (let j = 0; j < rowLen; j++) mat[r * rowLen + j] /= nrm;
      }
    }
    mgsInPlace(Y, N, l);
    for (let it = 0; it < 4; it++) {
      // Z = A^T * Y，存成 l 行 × M 列（每行一个基向量）
      const Z = new Float64Array(l * M);
      for (let r = 0; r < N; r++) {
        for (let c = 0; c < l; c++) {
          const yv = Y[r * l + c];
          if (!yv) continue;
          const aBase = r * M, zBase = c * M;
          for (let j = 0; j < M; j++) {
            const a = A[aBase + j];
            if (a !== 0) Z[zBase + j] += a * yv;
          }
        }
      }
      mgsRows(Z, l, M);
      const Y2 = new Float64Array(N * l);
      for (let j = 0; j < M; j++) {
        for (let r = 0; r < N; r++) {
          const a = A[r * M + j];
          if (!a) continue;
          for (let c = 0; c < l; c++) Y2[r * l + c] += a * Z[c * M + j];
        }
      }
      Y = Y2;
      mgsInPlace(Y, N, l);
    }
    // B = Y^T * A (l×M，Y 已正交列归一)
    const B = new Float64Array(l * M);
    for (let r = 0; r < N; r++) {
      for (let c = 0; c < l; c++) {
        const yv = Y[r * l + c];
        if (!yv) continue;
        const bBase = c * M, aBase = r * M;
        for (let j = 0; j < M; j++) {
          const a = A[aBase + j];
          if (a !== 0) B[bBase + j] += a * yv;
        }
      }
    }
    // G = B * B^T (l×l)
    const G = new Float64Array(l * l);
    for (let i = 0; i < l; i++) {
      for (let j = i; j < l; j++) {
        let s = 0;
        for (let m = 0; m < M; m++) s += B[i * M + m] * B[j * M + m];
        G[i * l + j] = s; G[j * l + i] = s;
      }
    }
    // Jacobi 对称特征分解
    const Ue = new Float64Array(l * l);
    for (let i = 0; i < l; i++) Ue[i * l + i] = 1;
    for (let sweep = 0; sweep < 40; sweep++) {
      let off = 0;
      for (let i = 0; i < l; i++) for (let j = i + 1; j < l; j++) off += G[i * l + j] * G[i * l + j];
      if (off < 1e-18) break;
      for (let p = 0; p < l; p++) {
        for (let q = p + 1; q < l; q++) {
          const apq = G[p * l + q];
          if (Math.abs(apq) < 1e-14) continue;
          const tau = (G[q * l + q] - G[p * l + p]) / (2 * apq);
          const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
          const cs = 1 / Math.sqrt(1 + t * t), sn = t * cs;
          const app = G[p * l + p], aqq = G[q * l + q];
          G[p * l + p] = app - t * apq; G[q * l + q] = aqq + t * apq; G[p * l + q] = G[q * l + p] = 0;
          for (let r = 0; r < l; r++) {
            if (r !== p && r !== q) {
              const grp = G[r * l + p], grq = G[r * l + q];
              G[r * l + p] = G[p * l + r] = cs * grp - sn * grq;
              G[r * l + q] = G[q * l + r] = sn * grp + cs * grq;
            }
            const urp = Ue[r * l + p], urq = Ue[r * l + q];
            Ue[r * l + p] = cs * urp - sn * urq;
            Ue[r * l + q] = sn * urp + cs * urq;
          }
        }
      }
    }
    const eig = [];
    for (let i = 0; i < l; i++) eig.push([Math.max(0, G[i * l + i]), i]);
    eig.sort((a, b) => b[0] - a[0]);

    // 词项投影矩阵 V：V[:, d] = B^T * Ue[:, d] / sigma_d（形状 M×k）
    const proj = new Float32Array(M * k);
    for (let d = 0; d < k; d++) {
      const colIdx = eig[d][1];
      const sigma = Math.sqrt(eig[d][0]) || 1e-12;
      for (let j = 0; j < M; j++) {
        let s = 0;
        for (let i = 0; i < l; i++) s += B[i * M + j] * Ue[i * l + colIdx];
        proj[j * k + d] = s / sigma;
      }
    }

    // 量化投影矩阵与文档向量（Int8 + 单全局缩放系数，无损精度到 ~0.4%）
    let maxProj = 0;
    for (let i = 0; i < proj.length; i++) maxProj = Math.max(maxProj, Math.abs(proj[i]));
    const projScale = maxProj / 127 || 1;
    const projQ = new Int8Array(proj.length);
    for (let i = 0; i < proj.length; i++) projQ[i] = Math.max(-127, Math.min(127, Math.round(proj[i] / projScale)));

    const docVecs = new Int8Array(N * k);
    const docLex = [];
    const docsMeta = corpus.docs.map((d, r) => {
      // 文档坐标 = 归一化 TF-IDF 行向量 * V^T
      const vec = new Float64Array(k);
      for (let j = 0; j < M; j++) {
        const a = A[r * M + j];
        if (a === 0) continue;
        for (let c = 0; c < k; c++) vec[c] += a * proj[j * k + c];
      }
      let nrm = 0;
      for (let c = 0; c < k; c++) nrm += vec[c] * vec[c];
      nrm = Math.sqrt(nrm) || 1;
      for (let c = 0; c < k; c++) docVecs[r * k + c] = Math.max(-127, Math.min(127, Math.round((vec[c] / nrm) * 127)));

      // 稀疏词项向量（存前 48 个高权重词项，供浏览器端 TF-IDF 余弦快速计算）
      const sparse = [];
      for (const [t, cnt] of tfMaps[r]) {
        const j = tIndex.get(t);
        if (j !== undefined) sparse.push([j, (1 + Math.log(cnt)) * idfArr[j]]);
      }
      sparse.sort((a, b) => b[1] - a[1]);
      const top = sparse.slice(0, 32);
      let ln = 0;
      top.forEach(x => { ln += x[1] * x[1]; });
      ln = Math.sqrt(ln) || 1;
      const packed = top.map(([j, w]) => [j, Math.round((w / ln) * 100) / 100]);
      docLex.push(packed);

      const copy = Object.assign({}, d);
      delete copy.text;
      return copy;
    });

    // 序列化为紧凑 base64（Int8 字节数组）
    function toB64(int8arr) {
      const bytes = new Uint8Array(int8arr.buffer);
      let bin = "";
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
      return btoa(bin);
    }

    return {
      dim: k,
      vocabCount: M,
      idf: idfArr.map(x => Math.round(x * 10000) / 10000),
      projScale: projScale,
      vocab: vocab,
      projB64: toB64(projQ),
      docVecB64: toB64(docVecs),
      lex: docLex,
      docs: docsMeta,
      entities: corpus.entities,
      nameDict: corpus.nameDict,
      stats: { docs: N, terms: M, dim: k, worksIndexed: corpus.worksIndexed, worksExcluded: corpus.worksExcluded, worksExtraIndexed: corpus.worksExtraIndexed || 0 },
    };
  }

  function fromB64(b64) {
    if (typeof Buffer !== "undefined") {
      const b = Buffer.from(b64, "base64");
      return new Int8Array(b.buffer, b.byteOffset, b.byteLength).slice();
    }
    const bin = atob(b64);
    const out = new Int8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) << 24 >> 24;
    return out;
  }

  function createSearcher(index) {
    const k = index.dim;
    const M = index.vocab.length;
    const projQ = fromB64(index.projB64);
    const docV = fromB64(index.docVecB64);
    const idf = index.idf;
    const projScale = index.projScale || 1;
    const tIdx = new Map(index.vocab.map((t, i) => [t, i]));
    const nDocs = index.docs.length;
    const entities = index.entities || [];
    const nameDict = index.nameDict || [];

    function embedQueryRaw(text) {
      const arr = rawTerms(text, nameDict);
      const tf = new Map();
      for (const t of arr) {
        const j = tIdx.get(t);
        if (j !== undefined) tf.set(j, (tf.get(j) || 0) + 1);
      }
      // LSA 稠密向量：稀疏 TF-IDF × 投影矩阵 V；同步构造稀疏 TF-IDF 查询向量
      const dense = new Float64Array(k);
      const qLex = new Map();
      let ln = 0, dn = 0;
      for (const [j, c] of tf) {
        const w = (1 + Math.log(c)) * idf[j];
        qLex.set(j, w);
        ln += w * w;
        for (let d = 0; d < k; d++) dense[d] += w * (projQ[j * k + d] * projScale);
      }
      for (let d = 0; d < k; d++) dn += dense[d] * dense[d];
      dn = Math.sqrt(dn) || 1;
      for (let d = 0; d < k; d++) dense[d] /= dn;
      const lexNorm = Math.sqrt(ln) || 1;
      for (const [j, w] of qLex) qLex.set(j, w / lexNorm);
      return { dense, qLex, termCount: tf.size };
    }

    // 建图邻接（用于图谱路径与邻域扩展）
    const adj = new Map(); // id -> [{other, dir, docIdx}]
    index.docs.forEach((d, di) => {
      if (d.type !== "edge") return;
      if (!adj.has(d.mentorId)) adj.set(d.mentorId, []);
      if (!adj.has(d.studentId)) adj.set(d.studentId, []);
      adj.get(d.mentorId).push({ other: d.studentId, dir: "down", docIdx: di });
      adj.get(d.studentId).push({ other: d.mentorId, dir: "up", docIdx: di });
    });
    const nameOf = {};
    index.docs.forEach(d => {
      if (d.mentorId) nameOf[d.mentorId] = d.mentor;
      if (d.studentId) nameOf[d.studentId] = d.student;
    });
    function labelOf(id) {
      if (nameOf[id]) return nameOf[id];
      const e = entities.find(x => x.id === id);
      return e ? e.name : id;
    }

    // 无向 BFS 最短路径（返回边 docIdx 序列与节点 id 序列）
    function shortestPaths(aId, bId, maxHops) {
      const results = [];
        // 用标准 BFS 队列逐层扩展，找到最短深度后收集全部最短简单路径（最多 3 条）
      const q = [[aId, [], new Set([aId])]];
      let bestLen = Infinity;
      while (q.length) {
        const [cur, edges, seen] = q.shift();
        if (edges.length >= bestLen || edges.length > (maxHops || 6)) continue;
        if (cur === bId) {
          if (edges.length < bestLen) { bestLen = edges.length; results.length = 0; }
          if (results.length < 3) results.push({ nodes: pathNodes(aId, edges), edgeIdx: edges.slice() });
          continue;
        }
        for (const nb of (adj.get(cur) || [])) {
          if (seen.has(nb.other)) continue;
          seen.add(nb.other);
          q.push([nb.other, edges.concat(nb.docIdx), seen]);
          seen.delete(nb.other);
        }
      }
      return results;
    }
    function pathNodes(aId, edgeIdxList) {
      // 由 BFS 顺序恢复节点序列（edgeIdxList 按顺序连接 aId → bId）
      const out = [aId];
      let cur = aId;
      for (const di of edgeIdxList) {
        const d = index.docs[di];
        cur = d.mentorId === cur ? d.studentId : d.mentorId;
        out.push(cur);
      }
      return out;
    }

    function search(query, opts) {
      const t0 = (typeof performance !== "undefined" ? performance.now() : Date.now());
      const limit = (opts && opts.limit) || 6;
      const q = String(query || "").trim();
      const foundEnt = linkEntities(q, entities);
      const entIds = foundEnt.map(e => e.id);
      const entSet = new Set(entIds);
      const { dense, qLex } = embedQueryRaw(q);

      // 元数据显式过滤：问「无年份/没年份」时按 year == null 筛选候选，但保留少量高分参照
      const askNoYear = /(没|无|缺|未).*?(年份|年载|具体年)|哪年.*(不知|不详|不清楚)/.test(q);
      const askMemoir = /回忆转述|听说|口述|转述|传闻/.test(q);

      // 方向意图解析：「某某的老师/师从谁」锁定 studentId=某某；「某某的学生/门下」锁定 mentorId=某某
      let focusStudentId = "", focusMentorId = "";
      for (const ent of entities) {
        const re = new RegExp(ent.match.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*(?:的|师从)?\\s*(?:老师|导师|师父)");
        if (re.test(q) || q.includes(ent.match + "师从")) { focusStudentId = ent.id; break; }
      }
      if (!focusStudentId) {
        for (const ent of entities) {
          const re = new RegExp(ent.match.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*(?:的|有哪些|有谁|有|收了哪些)?\\s*(?:学生|弟子|门人|徒弟)");
          if (re.test(q) || q.includes(ent.match + "门下")) { focusMentorId = ent.id; break; }
        }
      }

      // 为每条边预选出与问句词项重合度最高的一段证据原文（及该段自身的出处 URL）
      const qTermSet = new Set(rawTerms(q, nameDict).filter(t => !t.startsWith("@") || t === "@c_dian" || t === "@c_yy" || t === "@c_jiyun" || t === "@c_edit" || t === "@c_assist" || t === "@c_method"));
      function bestSegment(d) {
        if (!d.segs || !d.segs.length) return { text: d.quote || "", url: d.url || "" };
        // 句级切分（按分号/句号切出子句），计算子句 TF-IDF 向量与问句的余弦相似度，挑出最相关的 1–2 句
        const cands = [];
        for (const seg of d.segs) {
          const parts = seg.t.split(/[；;。]/).map(x => x.trim()).filter(x => x.length >= 6);
          const pool = parts.length ? parts : [seg.t];
          for (const c of pool) {
            const tf = new Map();
            rawTerms(c, nameDict).forEach(t => tf.set(t, (tf.get(t) || 0) + 1));
            let dot = 0, nrm = 0;
            for (const [t, cnt] of tf) {
              const j = tIdx.get(t);
              if (j === undefined) continue;
              const w = (1 + Math.log(cnt)) * idf[j];
              nrm += w * w;
              const qw = qLex.get(j);
              if (qw) dot += qw * w;
            }
            cands.push({ c, score: nrm ? dot / Math.sqrt(nrm) : 0, url: seg.u || d.url || "" });
          }
        }
        cands.sort((a, b) => b.score - a.score);
        if (!cands.length) return { text: d.quote || "", url: d.url || "" };
        let chosen = cands[0].c;
        if (cands[1] && cands[1].score >= cands[0].score * 0.7 && (cands[0].c.length + cands[1].c.length < 220) && !cands[0].c.includes(cands[1].c)) {
          chosen = cands[0].c + "……" + cands[1].c;
        }
        return { text: chosen.length > 250 ? chosen.slice(0, 250) + "…" : chosen, url: cands[0].url };
      }

      // 图谱路径扩展（≥2 个实体）
      const graphEdgeSet = new Set();
      const graphPathSet = new Set();
      const pathOrder = new Map();
      const pathSummaries = [];
      if (entIds.length >= 2) {
        // 对前 3 个两两组合找最短路径（通常问句最多提 2–3 人）
        for (let i = 0; i < Math.min(entIds.length, 3); i++) {
          for (let j = i + 1; j < Math.min(entIds.length, 3); j++) {
            const ps = shortestPaths(entIds[i], entIds[j], 6);
            ps.forEach(p => {
              p.edgeIdx.forEach((di, pos) => {
                graphEdgeSet.add(di); graphPathSet.add(di);
                if (!pathOrder.has(di)) pathOrder.set(di, pos);
              });
              pathSummaries.push(p.nodes.map(labelOf).join(" → "));
            });
          }
        }
      }
      // 图谱邻域补充：单实体且问「谁的学生/老师/师从谁」时补充 1 跳师承关系
      const askRel = /学生|弟子|门下|老师|师从|导师|跟着谁|谁教|徒弟/.test(q);
      const graphNeighborSet = new Set();
      if (entIds.length) {
        for (const eid of entIds) {
          for (const nb of (adj.get(eid) || [])) {
            if (askRel || graphEdgeSet.size === 0) {
              // 若问具体方法/细节，图邻居只作补充候选并降权，不挤掉向量高分的证据
              graphNeighborSet.add(nb.docIdx);
            }
          }
        }
      }

      const scored = index.docs.map((d, di) => {
        let dotLsa = 0;
        const base = di * k;
        for (let c = 0; c < k; c++) dotLsa += dense[c] * (docV[base + c] / 127);
        let dotLex = 0;
        for (const [j, w] of (index.lex[di] || [])) {
          const qw = qLex.get(j);
          if (qw) dotLex += qw * w;
        }
        const vecScore = 0.62 * Math.max(0, dotLsa) + 0.38 * Math.max(0, dotLex);
        let entHits = 0;
        (d.entityIds || []).forEach(id => { if (entSet.has(id)) entHits++; });
        const entBoost = entHits ? (entIds.length === 1 ? 0.34 : (entHits >= 2 ? 0.30 : 0.12)) : 0;
        let score = vecScore + entBoost;
        if (askNoYear && d.type === "edge") score += d.year == null ? 0.45 : -0.25;
        if (askMemoir && d.strength === "回忆转述") score += 0.45;
        if (d.type === "work") {
          if (/译著|翻译/.test(q) && /译/.test(d.meta || "")) score += 0.6;
          if (/论文|文章/.test(q) && (d.meta || "").includes("论文")) score += 0.5;
          if (/教材|课本/.test(q) && (d.meta || "").includes("教材")) score += 0.5;
        }
        if (focusStudentId && d.type === "edge") {
          if (d.studentId === focusStudentId) score += 0.65;
          else if (d.mentorId === focusStudentId) score -= 0.5;
        }
        if (focusMentorId && d.type === "edge") {
          if (d.mentorId === focusMentorId) score += 0.65;
          else if (d.studentId === focusMentorId) score -= 0.5;
        }
        const inPath = graphPathSet.has(di);
        const inGraph = graphEdgeSet.has(di) || graphNeighborSet.has(di);
        if (inPath) score += 1.5; // 图谱最短路径强制进入前排
        return { di, doc: d, cosLsa: +dotLsa.toFixed(3), cosTfIdf: +dotLex.toFixed(3), vecScore: +vecScore.toFixed(3), score, entHits, viaGraph: inGraph || graphNeighborSet.has(di), pathEdge: inPath, neighborOnly: !graphEdgeSet.has(di) && graphNeighborSet.has(di) && entHits === 0 && !focusStudentId && !focusMentorId };
      });

      scored.sort((a, b) => (b.score - a.score) || (a.di - b.di));

      // 结果集组成：路径边优先保留（按路径先后排序），其余按综合分填充
      const picked = [], used = new Set();
      const pathItems = scored.filter(x => x.pathEdge).sort((a, b) => (pathOrder.get(a.di) || 0) - (pathOrder.get(b.di) || 0));
      if (focusStudentId || focusMentorId) {
        // 明确问「X的老师 / X的学生」时，把符合方向的直接师承边按向量相关度排在最前
        const fid = focusStudentId || focusMentorId;
        const dirEdges = scored.filter(x => !x.pathEdge && x.doc.type === "edge" &&
          (focusStudentId ? x.doc.studentId === fid : x.doc.mentorId === fid)).sort((a, b) => b.vecScore - a.vecScore);
        pathItems.push(...dirEdges.filter(x => !pathItems.some(y => y.di === x.di)));
      }
      // 问「关系/传承/怎么传/联系/路径」时路径边全收；否则若路径存在也作为前排关系线索（最多 6 条）
      const wantPath = entIds.length >= 2 && (pathItems.length <= 4 || /传|关系|怎么|如何|路径|联系|师承/.test(q));
      const usePriority = wantPath || !!focusStudentId || !!focusMentorId;
      const pool = usePriority ? pathItems.concat(scored.filter(x => !pathItems.some(y => y.di === x.di))) : scored;
      for (const item of pool) {
        if (used.has(item.di)) continue;
        // 单实体且问方法/细节时，纯图邻域补充项最多 2 条，且向量分不能太低，避免无关名单稀释证据
        if (item.neighborOnly && !wantPath) {
          if (item.score - (item.entHits ? 0.34 : 0) < 0.12) continue;
          const alreadyNeighbor = picked.filter(x => x.neighborOnly).length;
          if (alreadyNeighbor >= 2) continue;
        }
        picked.push(item); used.add(item.di);
        if (picked.length >= limit) break;
      }

      const results = picked.map((x, idx) => {
        const bs = x.doc.type === "edge" ? bestSegment(x.doc) : { text: x.doc.quote || "", url: x.doc.url || "" };
        const item = Object.assign({}, x.doc, {
        quote: bs.text,
        url: bs.url || x.doc.url || "",
        ref: idx + 1,
        cosLsa: x.cosLsa,
        cosTfIdf: x.cosTfIdf,
        vecScore: x.vecScore,
        score: +x.score.toFixed(3),
        entHits: x.entHits,
        viaGraph: x.viaGraph,
        pathEdge: x.pathEdge,
      });
        delete item.segs;
        return item;
      });

      const ms = +(((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0)).toFixed(1);
      return {
        query: q,
        ms,
        dim: k,
        entities: foundEnt,
        paths: [...new Set(pathSummaries)],
        totalDocs: nDocs,
        returned: results.length,
        lowConfidence: results.length === 0 || (!entIds.length && results[0] && results[0].score < 0.22),
        results,
      };
    }

    return { search, embedQuery: text => embedQueryRaw(text).dense, index };
  }

  // 本地抽取式答案（不调用大模型）：只用召回证据里的字段与原句子串组装，带 [编号] 引用
  function cleanInnerQuote(q) {
    // 从「书名：「引文」」中优先抽出「」内原文子串，避免整段过长
    const str = String(q || "");
    const m = str.match(/「([^」]{8,90})」/);
    return m ? m[1] : str.replace(/^[^：]{1,40}：/, "").slice(0, 90);
  }

  function composeLocalAnswer(query, res) {
    const R = res.results || [];
    if (!R.length) return "本次在已入库证据库中没有检索到足够相关的记录（可换用人名全称或补充关系关键词试试）。";
    const sentences = [];
    if (res.scope === "works") {
      const who = res.entities.length ? res.entities[0].name : "";
      const main = R.filter(r => r.trust !== "官网直采");
      const extra = R.filter(r => r.trust === "官网直采");
      if (who) sentences.push(`在论文著作检索库中围绕「${who}」召回 ${res.returned} 条相关题录（其中已入库 ${main.length} 条、官网介绍页直采 ${extra.length} 条）：`);
      else sentences.push(`在论文著作检索库中按主题「${query}」召回 ${res.returned} 条相关题录（含官网公开页直采记录）：`);
      const listed = [];
      for (const r of R.slice(0, 4)) {
        const author = (r.meta || "").split(" · ")[0].replace(/著有$/, "");
        const yr = r.year ? `${r.year}年` : "年份未载";
        if (r.trust === "官网直采") {
          const roleInfo = (r.meta || "").split(" · ")[1] || "著作";
          listed.push(`${author}《${r.title.replace(/[《》]/g, "")}》（${roleInfo}${r.year ? "，" + yr : "，年份未载"}）[${r.ref}]`);
        } else {
          listed.push(`${author}《${r.title.replace(/[《》]/g, "")}》（${yr}，${r.trust}）[${r.ref}]`);
        }
      }
      if (listed.length) sentences.push(listed.join("；") + "。");
      if (extra.length) sentences.push(`提示：标「官网直采」的题录摘自文学院官网教师公开介绍页，每条附官网原句与链接，尚未逐条做人工语境审读，引用前请点开一手出处核对原句；官网未写明出版年份的一律留空。`);
      return sentences.join("");
    }
    const chainQuestions = /传|关系|路径|联系|影响|传承/.test(query);
    if (res.paths && res.paths.length && chainQuestions) {
      const chain = res.paths[0].split(" → ");
      sentences.push(`按师承图谱检索，${chain[0]}到${chain[chain.length - 1]}存在一条 ${chain.length - 1} 跳的受业/师承路径：${res.paths[0]}。`);
    }
    const edgeItems = R.filter(r => r.type === "edge");
    if (/的老师|师从谁|导师是谁|老师是谁/.test(query) && edgeItems.length) {
      const stu = res.entities.length ? res.entities[0].name : edgeItems[0].student;
      const parts = edgeItems.filter(r => r.student === stu).slice(0, 8).map(r => `${r.mentor}（${r.rel}${r.year ? "，" + r.year : "，年份未载"}）[${r.ref}]`);
      if (parts.length) sentences.push(`据库内师承边记录，${stu}的老师包括：${parts.join("、")}。`);
    } else if (/的学生|学生有|哪些学生|弟子|门下/.test(query) && edgeItems.length) {
      const men = res.entities.length ? res.entities[0].name : edgeItems[0].mentor;
      const parts = edgeItems.filter(r => r.mentor === men).slice(0, 8).map(r => `${r.student}（${r.rel}${r.year ? "，" + r.year : "，年份未载"}）[${r.ref}]`);
      if (parts.length) sentences.push(`据库内师承边记录，${men}门下已收录的学生有 ${parts.join("、")}（仅统计有证据入库的关系边）。`);
    } else {
      // 按召回 ref 顺序组合前 3 条主要证据；低于首条师承边综合分 55% 的图邻域补充项不写入正文以免干扰
      if (!edgeItems.length && R.some(r => r.type === "work")) {
        const worksR = R.filter(r => r.type === "work").slice(0, 6);
        const itemsTxt = worksR.map(r => `${r.title}（${(r.meta || "").split(" · ").slice(0, 3).join(" · ")}）[${r.ref}]`);
        const nExtra = worksR.filter(r => r.trust === "官网直采").length;
        sentences.push(`检索到以下 ${worksR.length} 条相关著述题录：` + itemsTxt.join("；") + "。" + (nExtra ? "其中标「官网直采」的条目来自学者官网公开个人介绍页，程序抽取题录、未逐条人工审校语境，建议点开一手链接核对原句；" : "") + "431 条「待复核」题录未纳入检索。");
      } else {
        const topEdgeScore = (edgeItems[0] && edgeItems[0].score) || 0;
        const primary = R.filter(r => r.type !== "edge" || r.score >= topEdgeScore * 0.55 || r.pathEdge).slice(0, 3);
      for (const r of primary) {
        if (r.type === "edge") {
          const ch = r.channel ? `，传承载体为「${r.channel.slice(0, 60)}」` : "";
          sentences.push(`${r.student}师从${r.mentor}（${r.rel}${r.year ? "·" + r.year : "·年份未载"}${ch}），相关记载：${r.quote}[${r.ref}]。`);
        } else if (r.type === "work") {
          sentences.push(r.trust === "官网直采" ? `官网著述题录 ${r.title}（${r.meta}）：官网原句「${r.quote}」[${r.ref}]。` : `著作记录：${r.quote}[${r.ref}]。`);

        } else {
          sentences.push(`学者简介（${r.title.split(" · ")[0]}）：${r.quote.slice(0, 110)}[${r.ref}]。`);
        }
        }
      }
    }
    let out = sentences.slice(0, 5).join(" ");
    if (res.lowConfidence) out = "本次检索相关度偏低，以下仅为最接近的记录，请点开原文链接核对：" + out;
    return out;
  }

  // 构造发给星火 RAG 的资料文本：严格对应 [1]–[K] 编号、附原文摘录与出处 URL，总长 ≤5600 字
  function buildSparkContext(query, res, opts) {
    const limit = (opts && opts.limit) || 6;
    const items = (res.results || []).slice(0, limit);
    const lines = [
      "（作答要求：你是师承资料问答助手。只能依据下方编号的证据作答，每讲一个事实都在句末用 [编号] 标出依据，如 [1]；不要合并不同边的事实，不要补充资料外的年份、人名或机构；若资料不足以回答问题，直接说明「检索到的证据不足以回答这一点」；用简体中文回答，200 字左右，可用简短分句，不要表格。）",
    ];
    items.forEach(r => {
      const tags = [r.meta || r.title, r.type === "edge" ? `关系强度：${r.strength || "未标"}` : "", r.trust === "官网直采" ? "注意：题录摘自官网教师介绍页，未注明年份或出版社时不要自行补写" : ""].filter(Boolean).join("｜");
      const q = (r.quote || r.fullQuote || "").slice(0, 500);
      const head = r.type === "edge" ? `【${r.mentor} → ${r.student}】` : r.type === "work" ? (r.trust === "官网直采" ? `【官网直采题录】` : `【已入库著作】`) : `【学者简介】`;
      lines.push(`[${r.ref}] ${head}${tags}`);
      if (r.channel) lines.push(`    传承载体：${r.channel}`);
      lines.push(`    证据原文：${q}`);
      lines.push(`    来源链接：${r.url || "（本地学者库结构化字段，可进世表详情核对）"}`);
    });
    return lines.join("\n").slice(0, 5800);
  }

  return {
    DIM, CONCEPTS, buildCorpus, buildWorksCorpus, buildModel, createSearcher, composeLocalAnswer, buildSparkContext, linkEntities, rawTerms,
  };
});
