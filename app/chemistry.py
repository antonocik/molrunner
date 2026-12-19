"""RDKit pipeline: input validation, conformer generation, force-field energies.

Validation runs inside the API request (fast, so the user gets immediate
feedback). Conformer search and minimisation run in the worker because they
are the expensive part of the pipeline.
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable

from rdkit import Chem, RDLogger
from rdkit.Chem import AllChem, Descriptors, rdMolDescriptors
from rdkit import __version__ as RDKIT_VERSION

RDLogger.DisableLog("rdApp.info")
RDLogger.DisableLog("rdApp.warning")

ProgressFn = Callable[[str, float], bool]


class ChemistryError(ValueError):
    """Raised when an input structure cannot be parsed or processed."""


class JobCanceled(Exception):
    """Raised when the worker notices a cancellation request mid-job."""


@dataclass
class ParsedMolecule:
    name: str
    input_type: str
    mol_block: str
    canonical_smiles: str
    formula: str
    heavy_atoms: int
    warnings: list[str] = field(default_factory=list)


def _clean_name(name: str | None, fallback: str) -> str:
    if not name:
        return fallback
    return " ".join(str(name).split())[:120] or fallback


def _formula(mol: Chem.Mol) -> str:
    try:
        return rdMolDescriptors.CalcMolFormula(mol)
    except Exception:
        return "?"


def _friendly_message(message: str) -> str:
    message = message.strip().splitlines()[0] if message.strip() else "Struktur tidak valid."
    valence = re.search(r"Explicit valence for atom # (\d+) (\w+), (\d+), is greater than permitted", message)
    if valence:
        return (
            f"Atom #{valence.group(1)} ({valence.group(2)}) memiliki valensi "
            f"{valence.group(3)} yang melebihi batas."
        )
    if "kekulize" in message.lower():
        return "Sistem aromatik tidak dapat dikelukulisasi; periksa ikatan rangkap pada cincin."
    if "non-ring atom" in message.lower():
        return "Posisi ikatan tidak valid pada atom non-cincin."
    return f"Struktur tidak valid: {message}"


def _sanitize_error(smiles: str) -> str:
    """Re-run parsing without sanitisation to surface a readable valence error."""
    raw = Chem.MolFromSmiles(smiles, sanitize=False)
    if raw is None:
        return "SMILES tidak dapat diparse. Periksa tanda kurung, cincin, dan simbol atom."
    try:
        Chem.SanitizeMol(raw)
    except Exception as exc:  # noqa: BLE001 - RDKit raises varied exception types
        return _friendly_message(str(exc))
    return "SMILES tidak dapat diparse."


def _molblock_error(block: str) -> str:
    raw = Chem.MolFromMolBlock(block, sanitize=False, removeHs=False)
    if raw is None:
        return "Blok mol tidak dapat dibaca. Pastikan format SDF/MOL valid dan diakhiri 'M  END'."
    try:
        Chem.SanitizeMol(raw)
    except Exception as exc:  # noqa: BLE001
        return _friendly_message(str(exc))
    return "Blok mol tidak dapat dibaca."


def _largest_fragment(mol: Chem.Mol, warnings: list[str], keep_largest: bool) -> Chem.Mol:
    frags = list(Chem.GetMolFrags(mol, asMols=True, sanitizeFrags=True))
    if len(frags) <= 1:
        return mol
    if not keep_largest:
        warnings.append(
            f"Input berisi {len(frags)} fragmen terpisah; konformer 3D mungkin gagal dibangkitkan."
        )
        return mol
    frags.sort(key=lambda frag: frag.GetNumHeavyAtoms(), reverse=True)
    dropped = [Chem.MolToSmiles(frag) for frag in frags[1:]]
    warnings.append(
        f"Input berisi {len(frags)} fragmen; hanya fragmen terbesar yang dihitung "
        f"(dibuang: {', '.join(dropped[:5])}{'…' if len(dropped) > 5 else ''})."
    )
    return frags[0]


def _finalize(mol: Chem.Mol, name: str, input_type: str, warnings: list[str]) -> ParsedMolecule:
    if mol.GetNumAtoms() == 0:
        raise ChemistryError("Struktur tidak memiliki atom.")
    mol.SetProp("_Name", name)
    try:
        mol_block = Chem.MolToMolBlock(mol)
    except Exception as exc:  # noqa: BLE001
        raise ChemistryError(f"Struktur tidak dapat diserialisasi: {exc}") from exc
    return ParsedMolecule(
        name=name,
        input_type=input_type,
        mol_block=mol_block,
        canonical_smiles=Chem.MolToSmiles(mol),
        formula=_formula(mol),
        heavy_atoms=mol.GetNumHeavyAtoms(),
        warnings=warnings,
    )


def validate_smiles(smiles: str, name: str | None = None, keep_largest: bool = True) -> ParsedMolecule:
    smiles = (smiles or "").strip()
    if not smiles:
        raise ChemistryError("SMILES kosong.")
    if len(smiles) > 20000:
        raise ChemistryError("SMILES terlalu panjang (maksimal 20.000 karakter).")
    mol = Chem.MolFromSmiles(smiles)
    if mol is None:
        raise ChemistryError(_sanitize_error(smiles))
    warnings: list[str] = []
    mol = _largest_fragment(mol, warnings, keep_largest)
    if Chem.GetFormalCharge(mol) != 0:
        warnings.append(f"Molekul bermuatan total {Chem.GetFormalCharge(mol):+d}.")
    radicals = Descriptors.NumRadicalElectrons(mol)
    if radicals:
        warnings.append(f"Molekul memiliki {int(radicals)} elektron radikal.")
    label = _clean_name(name, _formula(mol))
    return _finalize(mol, label, "smiles", warnings)


def validate_mol_block(block: str, name: str | None = None, keep_largest: bool = True, input_type: str = "sdf") -> ParsedMolecule:
    block = (block or "").replace("\r\n", "\n").strip("\n")
    if not block.strip():
        raise ChemistryError("Blok mol kosong.")
    mol = Chem.MolFromMolBlock(block, sanitize=True, removeHs=False)
    if mol is None:
        raise ChemistryError(_molblock_error(block))
    warnings: list[str] = []
    try:
        mol = Chem.RemoveHs(mol)
    except Exception:  # noqa: BLE001 - keep explicit hydrogens if removal fails
        pass
    mol = _largest_fragment(mol, warnings, keep_largest)
    title = block.splitlines()[0].strip() if block.splitlines() else ""
    label = _clean_name(name or title, "Molekul SDF")
    return _finalize(mol, label, input_type, warnings)


def split_sdf_records(text: str) -> list[str]:
    return [record.strip("\n") for record in text.replace("\r\n", "\n").split("$$$$") if record.strip()]


def split_smiles_entries(text: str) -> list[tuple[str, str | None]]:
    """Parse SMILES input, one entry per line, optionally ``SMILES<TAB>nama``."""
    entries: list[tuple[str, str | None]] = []
    for line in text.replace("\r\n", "\n").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        entries.append((parts[0], " ".join(parts[1:]) or None))
    return entries


def _energy_stats(energies: list[float]) -> dict[str, float] | None:
    if not energies:
        return None
    return {
        "min": round(min(energies), 6),
        "max": round(max(energies), 6),
        "mean": round(sum(energies) / len(energies), 6),
        "spread": round(max(energies) - min(energies), 6),
        "unit": "kcal/mol",
    }


def _make_force_field(mol: Chem.Mol, requested: str, warnings: list[str]):
    """Return (factory, label). Factory maps a conformer id to an initialised force field."""
    if requested in ("auto", "mmff94", "mmff94s"):
        variant = "MMFF94s" if requested == "mmff94s" else "MMFF94"
        if AllChem.MMFFHasAllMoleculeParams(mol):
            props = AllChem.MMFFGetMoleculeProperties(mol, mmffVariant=variant)
            return (lambda cid: AllChem.MMFFGetMoleculeForceField(mol, props, confId=cid)), variant
        warnings.append(
            f"Parameter {variant} tidak tersedia untuk molekul ini; energi dihitung dengan UFF."
        )
    if AllChem.UFFHasAllMoleculeParams(mol):
        return (lambda cid: AllChem.UFFGetMoleculeForceField(mol, confId=cid)), "UFF"
    warnings.append("Parameter MMFF maupun UFF tidak tersedia; energi tidak dihitung.")
    return None, None


def _properties(mol: Chem.Mol) -> dict[str, Any]:
    flat = Chem.RemoveHs(Chem.Mol(mol))
    props: dict[str, Any] = {}

    def safe(key: str, fn: Callable[[], Any], default: Any = None) -> None:
        try:
            props[key] = fn()
        except Exception:  # noqa: BLE001 - descriptors can fail on exotic species
            props[key] = default

    safe("formula", lambda: rdMolDescriptors.CalcMolFormula(flat), "?")
    safe("molecular_weight", lambda: round(Descriptors.MolWt(flat), 4))
    safe("exact_mass", lambda: round(Descriptors.ExactMolWt(flat), 5))
    safe("logp", lambda: round(Descriptors.MolLogP(flat), 4))
    safe("tpsa", lambda: round(Descriptors.TPSA(flat), 3))
    safe("hbd", lambda: int(Descriptors.NumHDonors(flat)))
    safe("hba", lambda: int(Descriptors.NumHAcceptors(flat)))
    safe("rotatable_bonds", lambda: int(Descriptors.NumRotatableBonds(flat)))
    safe("rings", lambda: int(Descriptors.RingCount(flat)))
    safe("aromatic_rings", lambda: int(Descriptors.NumAromaticRings(flat)))
    safe("heavy_atoms", lambda: int(flat.GetNumHeavyAtoms()))
    safe("total_atoms", lambda: int(mol.GetNumAtoms()))
    safe("formal_charge", lambda: int(Chem.GetFormalCharge(flat)))
    safe("fraction_csp3", lambda: round(Descriptors.FractionCSP3(flat), 4))
    safe("radical_electrons", lambda: int(Descriptors.NumRadicalElectrons(flat)))
    safe("canonical_smiles", lambda: Chem.MolToSmiles(flat))
    safe("inchi", lambda: Chem.MolToInchi(flat) or None)
    safe("inchikey", lambda: Chem.MolToInchiKey(flat) or None)
    safe(
        "stereocenters",
        lambda: [{"atom": int(idx), "label": label} for idx, label in Chem.FindMolChiralCenters(flat, includeUnassigned=False)],
        [],
    )
    return props


def compute(
    mol_block: str,
    name: str,
    options: Any,
    on_progress: ProgressFn | None = None,
) -> dict[str, Any]:
    """Generate, minimise and score conformers for a validated molecule."""
    started = time.perf_counter()
    warnings: list[str] = []

    def report(stage: str, fraction: float) -> None:
        if on_progress and on_progress(stage, fraction):
            raise JobCanceled()

    report("Menyiapkan struktur", 0.05)
    mol = Chem.MolFromMolBlock(mol_block, sanitize=True, removeHs=False)
    if mol is None:
        raise ChemistryError("Struktur tersimpan tidak dapat dibaca ulang oleh RDKit.")
    try:
        mol = Chem.RemoveHs(mol)
    except Exception:  # noqa: BLE001
        pass
    mol.SetProp("_Name", name)
    mol = Chem.AddHs(mol)

    report("Membangkitkan konformer", 0.12)
    params = AllChem.ETKDGv3()
    params.randomSeed = int(options.seed)
    params.pruneRmsThresh = float(options.prune_rms)
    params.numThreads = 0
    params.useSmallRingTorsions = True
    params.useMacrocycleTorsions = True
    params.enforceChirality = True
    embed_started = time.perf_counter()
    conf_ids = list(AllChem.EmbedMultipleConfs(mol, numConfs=int(options.num_conformers), params=params))
    if not conf_ids:
        params.useRandomCoords = True
        conf_ids = list(AllChem.EmbedMultipleConfs(mol, numConfs=int(options.num_conformers), params=params))
    if not conf_ids:
        raise ChemistryError(
            "RDKit gagal membangkitkan konformer 3D. Coba naikkan jumlah percobaan, "
            "nonaktifkan pemangkasan RMS, atau periksa geometri molekul."
        )
    embed_seconds = time.perf_counter() - embed_started
    if len(conf_ids) < options.num_conformers:
        warnings.append(
            f"{options.num_conformers - len(conf_ids)} konformer dipangkas karena terlalu mirip "
            f"(ambang RMS {options.prune_rms} Å)."
        )

    report("Menyiapkan medan gaya", 0.4)
    factory, ff_label = _make_force_field(mol, options.force_field, warnings)

    conformers: list[dict[str, Any]] = []
    optimize_started = time.perf_counter()
    total = len(conf_ids)
    for position, conf_id in enumerate(conf_ids):
        fraction = 0.42 + 0.5 * (position / max(total, 1))
        report(f"Mengoptimasi konformer {position + 1}/{total}", fraction)
        energy: float | None = None
        converged: bool | None = None
        if factory is not None:
            ff = factory(conf_id)
            if ff is not None:
                ff.Initialize()
                if options.optimize:
                    converged = ff.Minimize(maxIts=int(options.max_iters)) == 0
                energy = float(ff.CalcEnergy())
        conformers.append(
            {
                "source_index": position,
                "conf_id": conf_id,
                "energy": None if energy is None else round(energy, 4),
                "converged": converged,
                "mol_block": Chem.MolToMolBlock(mol, confId=conf_id),
            }
        )
    optimize_seconds = time.perf_counter() - optimize_started

    if options.optimize and factory is not None:
        not_converged = sum(1 for conf in conformers if conf["converged"] is False)
        if not_converged:
            warnings.append(
                f"{not_converged} konformer tidak konvergen dalam {options.max_iters} iterasi."
            )

    conformers.sort(key=lambda conf: (conf["energy"] is None, conf["energy"] if conf["energy"] is not None else 0.0))
    energies = [conf["energy"] for conf in conformers if conf["energy"] is not None]
    best = min(energies) if energies else None
    for index, conf in enumerate(conformers):
        conf["index"] = index
        if conf["energy"] is not None and best is not None:
            conf["relative_energy"] = round(conf["energy"] - best, 4)
        else:
            conf["relative_energy"] = None
        conf.pop("conf_id", None)

    report("Menghitung properti", 0.95)
    properties = _properties(mol)

    return {
        "force_field": ff_label,
        "optimized": bool(options.optimize),
        "requested_conformers": int(options.num_conformers),
        "embedded_conformers": len(conf_ids),
        "properties": properties,
        "energies": _energy_stats(energies),
        "conformers": conformers,
        "warnings": warnings,
        "timing": {
            "embed_seconds": round(embed_seconds, 3),
            "optimize_seconds": round(optimize_seconds, 3),
            "total_seconds": round(time.perf_counter() - started, 3),
        },
        "rdkit_version": RDKIT_VERSION,
    }
