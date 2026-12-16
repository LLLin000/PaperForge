"""Repeatable 30-query Chinese/English cross-lingual retrieval evaluation.

Corpus: 30 synthetic English research titles across multiple biomedical and
engineering domains (no overlap with a single user field of study).
Each item has a semantically equivalent Chinese and English query. Evaluates
title-level ranking (Recall@1/5, MRR, nDCG@5) for:
  - lexical baseline (lowercase token overlap; expected ~0 for zh->en)
  - GTE title bridge (the production cross-lingual bridge encoder)
Also reports cold title/index encode latency, warm query p50/p95 latency,
and peak RSS when psutil is available.

Usage:
  python scripts/dev/retrieval_crosslingual_eval.py [--json path]
The default encoder is the installed local GTE int8 model.  Use
--encoder fake only for CI unit checks (deterministic synthetic vectors).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import statistics
import time
import tracemalloc
from collections.abc import Callable
from pathlib import Path

# id, domain, English title, Chinese query, English query
PAIRS: list[dict[str, str]] = [
    {
        "id": 'P01',
        "domain": 'orthopedics',
        "title": 'Cartilage Hydrogel Scaffolds for Osteochondral Regeneration',
        "zh": '软骨水凝胶支架用于骨软骨再生',
        "en": 'cartilage hydrogel scaffolds for osteochondral regeneration',
    },
    {
        "id": 'P02',
        "domain": 'orthopedics',
        "title": 'Rotator Cuff Tendon Healing After Arthroscopic Repair',
        "zh": '关节镜修复后肩袖肌腱愈合',
        "en": 'rotator cuff tendon healing after arthroscopic repair',
    },
    {
        "id": 'P03',
        "domain": 'cardiology',
        "title": 'SGLT2 Inhibition Reduces Heart Failure Hospitalization',
        "zh": 'SGLT2抑制剂降低心力衰竭住院风险',
        "en": 'SGLT2 inhibition reduces heart failure hospitalization',
    },
    {
        "id": 'P04',
        "domain": 'cardiology',
        "title": 'Machine Learning ECG Screening for Atrial Fibrillation',
        "zh": '机器学习心电图筛查房颤',
        "en": 'machine learning ECG screening for atrial fibrillation',
    },
    {
        "id": 'P05',
        "domain": 'oncology',
        "title": 'Liquid Biopsy Circulating Tumor DNA in Colorectal Cancer',
        "zh": '循环肿瘤DNA液体活检用于结直肠癌',
        "en": 'liquid biopsy circulating tumor DNA in colorectal cancer',
    },
    {
        "id": 'P06',
        "domain": 'oncology',
        "title": 'CAR T Cell Therapy Resistance in B Cell Lymphoma',
        "zh": 'CAR-T细胞治疗B细胞淋巴瘤耐药',
        "en": 'CAR T cell therapy resistance in B cell lymphoma',
    },
    {
        "id": 'P07',
        "domain": 'neuroscience',
        "title": 'Microglia Synaptic Pruning in Alzheimer Disease',
        "zh": '小胶质细胞突触修剪与阿尔茨海默病',
        "en": 'microglia synaptic pruning in Alzheimer disease',
    },
    {
        "id": 'P08',
        "domain": 'neuroscience',
        "title": 'Deep Brain Stimulation for Treatment Resistant Depression',
        "zh": '脑深部电刺激治疗难治性抑郁',
        "en": 'deep brain stimulation for treatment resistant depression',
    },
    {
        "id": 'P09',
        "domain": 'materials',
        "title": 'Self Healing Conductive Hydrogel for Wearable Sensors',
        "zh": '自愈合导电水凝胶用于可穿戴传感器',
        "en": 'self healing conductive hydrogel for wearable sensors',
    },
    {
        "id": 'P10',
        "domain": 'materials',
        "title": 'Bioactive Glass Coating on Titanium Implants',
        "zh": '钛植入物表面生物活性玻璃涂层',
        "en": 'bioactive glass coating on titanium implants',
    },
    {
        "id": 'P11',
        "domain": 'immunology',
        "title": 'Regulatory T Cells in Autoimmune Encephalitis',
        "zh": '调节性T细胞与自身免疫性脑炎',
        "en": 'regulatory T cells in autoimmune encephalitis',
    },
    {
        "id": 'P12',
        "domain": 'immunology',
        "title": 'Trained Immunity in Sepsis Associated Organ Dysfunction',
        "zh": '脓毒症器官功能障碍中的训练免疫',
        "en": 'trained immunity in sepsis associated organ dysfunction',
    },
    {
        "id": 'P13',
        "domain": 'metabolism',
        "title": 'Brown Adipose Tissue Thermogenesis and Insulin Sensitivity',
        "zh": '棕色脂肪产热与胰岛素敏感性',
        "en": 'brown adipose tissue thermogenesis and insulin sensitivity',
    },
    {
        "id": 'P14',
        "domain": 'metabolism',
        "title": 'Hepatic FGF21 Signaling in Non Alcoholic Fatty Liver',
        "zh": '肝脏FGF21信号与非酒精性脂肪肝',
        "en": 'hepatic FGF21 signaling in non alcoholic fatty liver',
    },
    {
        "id": 'P15',
        "domain": 'infectious',
        "title": 'Rapid Nanopore Sequencing for Drug Resistant Tuberculosis',
        "zh": '纳米孔测序快速检测耐药结核',
        "en": 'rapid nanopore sequencing for drug resistant tuberculosis',
    },
    {
        "id": 'P16',
        "domain": 'infectious',
        "title": 'Monoclonal Antibody Prophylaxis Against RSV in Infants',
        "zh": '单克隆抗体预防婴儿呼吸道合胞病毒',
        "en": 'monoclonal antibody prophylaxis against RSV in infants',
    },
    {
        "id": 'P17',
        "domain": 'radiology',
        "title": 'Radiomics Prediction of Lymph Node Metastasis in Lung Cancer',
        "zh": '影像组学预测肺癌淋巴结转移',
        "en": 'radiomics prediction of lymph node metastasis in lung cancer',
    },
    {
        "id": 'P18',
        "domain": 'radiology',
        "title": 'Low Dose CT Screening for Early Lung Nodules',
        "zh": '低剂量CT筛查早期肺结节',
        "en": 'low dose CT screening for early lung nodules',
    },
    {
        "id": 'P19',
        "domain": 'bioinformatics',
        "title": 'Single Cell RNA Sequencing of Tumor Microenvironment',
        "zh": '单细胞RNA测序解析肿瘤微环境',
        "en": 'single cell RNA sequencing of tumor microenvironment',
    },
    {
        "id": 'P20',
        "domain": 'bioinformatics',
        "title": 'Protein Language Model Design of Enzyme Variants',
        "zh": '蛋白质语言模型设计酶变体',
        "en": 'protein language model design of enzyme variants',
    },
    {
        "id": 'P21',
        "domain": 'ophthalmology',
        "title": 'Anti VEGF Therapy Response in Diabetic Retinopathy',
        "zh": '抗VEGF治疗糖尿病视网膜病变应答',
        "en": 'anti VEGF therapy response in diabetic retinopathy',
    },
    {
        "id": 'P22',
        "domain": 'ophthalmology',
        "title": 'Optical Coherence Tomography Angiography of Glaucoma',
        "zh": '青光眼的血流OCT血管成像',
        "en": 'optical coherence tomography angiography of glaucoma',
    },
    {
        "id": 'P23',
        "domain": 'pediatrics',
        "title": 'Early Enteral Feeding in Extremely Preterm Neonates',
        "zh": '超早产儿早期肠内喂养',
        "en": 'early enteral feeding in extremely preterm neonates',
    },
    {
        "id": 'P24',
        "domain": 'respiratory',
        "title": 'Pulmonary Rehabilitation After Acute Respiratory Distress',
        "zh": '急性呼吸窘迫后的肺康复',
        "en": 'pulmonary rehabilitation after acute respiratory distress',
    },
    {
        "id": 'P25',
        "domain": 'urology',
        "title": 'PSMA PET Imaging for Prostate Cancer Recurrence',
        "zh": 'PSMA PET显像定位前列腺癌复发',
        "en": 'PSMA PET imaging for prostate cancer recurrence',
    },
    {
        "id": 'P26',
        "domain": 'dermatology',
        "title": 'JAK Inhibitors in Atopic Dermatitis Clinical Trials',
        "zh": 'JAK抑制剂治疗特应性皮炎临床试验',
        "en": 'JAK inhibitors in atopic dermatitis clinical trials',
    },
    {
        "id": 'P27',
        "domain": 'pharmacology',
        "title": 'Population Pharmacokinetics of Vancomycin in Children',
        "zh": '儿童万古霉素群体药代动力学',
        "en": 'population pharmacokinetics of vancomycin in children',
    },
    {
        "id": 'P28',
        "domain": 'publichealth',
        "title": 'Wearable Devices for Cardiovascular Risk Factor Monitoring',
        "zh": '可穿戴设备监测心血管危险因素',
        "en": 'wearable devices for cardiovascular risk factor monitoring',
    },
    {
        "id": 'P29',
        "domain": 'genetics',
        "title": 'CRISPR Base Editing Correction of Sickle Cell Mutation',
        "zh": 'CRISPR碱基编辑纠正镰状细胞突变',
        "en": 'CRISPR base editing correction of sickle cell mutation',
    },
    {
        "id": 'P30',
        "domain": 'biomedical',
        "title": 'Digital Twin Modeling of Personalized Drug Response',
        "zh": '个体化药物反应数字孪生建模',
        "en": 'digital twin modeling of personalized drug response',
    },
]

_WORD_RE = re.compile(r"[a-z0-9]+")


def _lexical_rank(query: str, titles: list[tuple[str, str]]) -> list[str]:
    q = {w for w in _WORD_RE.findall(query.lower()) if len(w) >= 3}
    if not q:
        return [pid for pid, _t in titles]
    scored = []
    for pid, title in titles:
        words = set(_WORD_RE.findall(title.lower()))
        scored.append((len(q & words), pid))
    scored.sort(key=lambda x: (-x[0], x[1]))
    return [pid for _s, pid in scored]


def _metrics(ranked_ids: list[str], target: str, k: int = 5) -> tuple[float, float, float, float]:
    try:
        rank = ranked_ids.index(target) + 1
    except ValueError:
        rank = 10**9
    recall1 = 1.0 if rank <= 1 else 0.0
    recall5 = 1.0 if rank <= k else 0.0
    mrr = 1.0 / rank if rank <= k else 0.0
    dcg = 1.0 / math.log2(rank + 1) if rank <= k else 0.0
    idcg = 1.0  # one relevant document
    return recall1, recall5, mrr if recall5 else 0.0, dcg / idcg


def evaluate(
    encode_fn: Callable[[list[str]], list[list[float]]],
    *,
    pairs: list[dict[str, str]] = PAIRS,
) -> dict:
    from paperforge.embedding.crosslingual_bridge import cosine

    titles = [(p["id"], p["title"]) for p in pairs]
    title_map = dict(titles)
    pids = [pid for pid, _ in titles]

    tracemalloc.start()
    t0 = time.perf_counter()
    title_vecs = encode_fn([title_map[pid] for pid in pids])
    cold_encode_s = time.perf_counter() - t0
    pcold, _peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    vec_by_pid = {pid: vec for pid, vec in zip(pids, title_vecs, strict=True)}

    rows = []
    warm_latencies: list[float] = []
    for p in pairs:
        t = time.perf_counter()
        qvec = encode_fn([p["zh"]])[0]
        warm_latencies.append(time.perf_counter() - t)
        ranked_ids = sorted(
            pids,
            key=lambda pid: (-cosine(qvec, vec_by_pid[pid]), pid),
        )
        r1, r5, mrr, ndcg = _metrics(ranked_ids, p["id"])
        # Honest Chinese-query lexical baseline: CJK tokens do not overlap
        # with English titles, so this demonstrates the pre-bridge failure.
        lex_rank = _lexical_rank(p["zh"], titles)
        l_r1, l_r5, l_mrr, l_ndcg = _metrics(lex_rank, p["id"])
        rows.append(
            {
                "id": p["id"],
                "domain": p["domain"],
                "zh": p["zh"],
                "rank": ranked_ids.index(p["id"]) + 1,
                "recall@1": r1,
                "recall@5": r5,
                "mrr": mrr,
                "ndcg@5": ndcg,
                "lexical_rank": lex_rank.index(p["id"]) + 1,
                "lexical_recall@5": l_r5,
                "lexical_mrr": l_mrr,
                "lexical_ndcg@5": l_ndcg,
            }
        )

    n = len(rows)
    warm_sorted = sorted(warm_latencies)
    def pct(values: list[float], q: float) -> float:
        if not values:
            return 0.0
        idx = min(len(values) - 1, max(0, int(round(q * (len(values) - 1)))))
        return values[idx]

    rss_mb = None
    try:
        import psutil  # type: ignore

        rss_mb = round(psutil.Process(os.getpid()).memory_info().rss / (1024 * 1024), 2)
    except Exception:  # noqa: BLE001
        pass

    return {
        "queries": n,
        "domains": sorted({p["domain"] for p in pairs}),
        "cold_title_encode_s": round(cold_encode_s, 3),
        "warm_query_p50_s": round(statistics.median(warm_latencies), 4) if warm_latencies else 0.0,
        "warm_query_p95_s": round(pct(warm_sorted, 0.95), 4),
        "peak_python_trace_mb": round(pcold / (1024 * 1024), 2),
        "process_rss_mb": rss_mb,
        "recall@1": round(sum(r["recall@1"] for r in rows) / n, 4),
        "recall@5": round(sum(r["recall@5"] for r in rows) / n, 4),
        "mrr": round(sum(r["mrr"] for r in rows) / n, 4),
        "ndcg@5": round(sum(r["ndcg@5"] for r in rows) / n, 4),
        "lexical_recall@5": round(sum(r["lexical_recall@5"] for r in rows) / n, 4),
        "lexical_mrr": round(sum(r["lexical_mrr"] for r in rows) / n, 4),
        "lexical_ndcg@5": round(sum(r["lexical_ndcg@5"] for r in rows) / n, 4),
        "rows": rows,
    }


def _fake_encode(texts: list[str]) -> list[list[float]]:
    # Deterministic topic-vector for CI: pair id inferred from query/text is
    # not available here; use hashed n-grams so tests only check plumbing.
    out = []
    for text in texts:
        vec = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
        for i, ch in enumerate(text.lower()):
            vec[(ord(ch) + i) % 6] += 1.0
        out.append(vec)
    return out


def _gte_encode(texts: list[str]) -> list[list[float]]:
    from paperforge.embedding.providers.onnx_local import OnnxLocalEmbeddingProvider

    provider = OnnxLocalEmbeddingProvider(vault=None, dimension=768, mode="interactive")
    return provider.encode(texts)


def _potion_encode(texts: list[str]) -> list[list[float]]:
    from paperforge.embedding.providers.model2vec_local import Model2VecEmbeddingProvider

    provider = Model2VecEmbeddingProvider(vault=None, dimension=256)
    return provider.encode(texts)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", default="")
    ap.add_argument("--encoder", choices=["gte", "potion", "fake"], default="gte")
    args = ap.parse_args()
    fn = {"gte": _gte_encode, "potion": _potion_encode, "fake": _fake_encode}[args.encoder]
    result = evaluate(fn)
    payload = json.dumps(result, ensure_ascii=False, indent=2)
    if args.json:
        Path(args.json).write_text(payload, encoding="utf-8")
    print(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
