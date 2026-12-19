import pytest
from rdkit import Chem

from app import chemistry
from app.schemas import JobOptions


def _sdf_block(smiles: str, name: str) -> str:
    mol = Chem.MolFromSmiles(smiles)
    mol.SetProp("_Name", name)
    return Chem.MolToMolBlock(mol)


def test_validate_smiles_normalizes_and_reports_formula():
    parsed = chemistry.validate_smiles("OCC", "Etanol")
    assert parsed.name == "Etanol"
    assert parsed.formula == "C2H6O"
    assert parsed.heavy_atoms == 3
    assert parsed.input_type == "smiles"
    assert parsed.canonical_smiles == "CCO"
    assert "M  END" in parsed.mol_block


def test_validate_smiles_defaults_name_to_formula():
    parsed = chemistry.validate_smiles("c1ccccc1")
    assert parsed.name == "C6H6"


def test_validate_smiles_keeps_largest_fragment():
    parsed = chemistry.validate_smiles("CC(=O)[O-].[Na+]")
    assert parsed.heavy_atoms == 4
    assert any("fragmen terbesar" in warning for warning in parsed.warnings)
    assert any("bermuatan" in warning for warning in parsed.warnings)


def test_validate_smiles_reports_valence_error_in_indonesian():
    with pytest.raises(chemistry.ChemistryError) as excinfo:
        chemistry.validate_smiles("C(C)(C)(C)(C)C")
    assert "valensi" in str(excinfo.value)


def test_validate_smiles_rejects_broken_syntax():
    with pytest.raises(chemistry.ChemistryError):
        chemistry.validate_smiles("C1CC")
    with pytest.raises(chemistry.ChemistryError):
        chemistry.validate_smiles("   ")


def test_parse_sdf_records():
    text = _sdf_block("CCO", "Etanol") + "$$$$\n" + _sdf_block("c1ccccc1", "Benzena") + "$$$$\n"
    records = chemistry.split_sdf_records(text)
    assert len(records) == 2
    parsed = chemistry.validate_mol_block(records[1])
    assert parsed.name == "Benzena"
    assert parsed.formula == "C6H6"
    assert parsed.input_type == "sdf"


def test_validate_mol_block_rejects_garbage():
    with pytest.raises(chemistry.ChemistryError):
        chemistry.validate_mol_block("ini bukan molblock")


def test_compute_produces_sorted_conformers_and_properties():
    parsed = chemistry.validate_smiles("CC(C)Cc1ccc(cc1)C(C)C(=O)O", "Ibuprofen")
    result = chemistry.compute(
        parsed.mol_block,
        parsed.name,
        JobOptions(num_conformers=4, max_iters=200, prune_rms=0.0),
    )
    assert result["force_field"] == "MMFF94"
    assert result["embedded_conformers"] >= 1
    assert len(result["conformers"]) == result["embedded_conformers"]
    energies = [conf["energy"] for conf in result["conformers"]]
    assert all(isinstance(energy, float) for energy in energies)
    assert energies == sorted(energies)
    assert result["conformers"][0]["relative_energy"] == 0
    assert result["energies"]["min"] == energies[0]
    assert result["properties"]["formula"] == "C13H18O2"
    assert result["properties"]["molecular_weight"] == pytest.approx(206.28, abs=0.01)
    assert result["properties"]["canonical_smiles"]
    assert result["properties"]["inchi"].startswith("InChI=")
    assert result["conformers"][0]["mol_block"].count("\n") > 5
    assert result["timing"]["total_seconds"] > 0


def test_compute_falls_back_to_uff_when_mmff_params_are_missing():
    parsed = chemistry.validate_smiles("C[Sn](C)(C)C", "Tetrametilstanana")
    result = chemistry.compute(parsed.mol_block, parsed.name, JobOptions(num_conformers=1, max_iters=50))
    assert result["force_field"] == "UFF"
    assert any("UFF" in warning for warning in result["warnings"])
    assert result["conformers"][0]["energy"] is not None


def test_compute_without_optimization_keeps_single_point_energy():
    parsed = chemistry.validate_smiles("CCO", "Etanol")
    result = chemistry.compute(
        parsed.mol_block,
        parsed.name,
        JobOptions(num_conformers=1, optimize=False, max_iters=100),
    )
    assert result["optimized"] is False
    assert result["conformers"][0]["converged"] is None
    assert isinstance(result["conformers"][0]["energy"], float)


def test_compute_honours_cancellation():
    parsed = chemistry.validate_smiles("CCO", "Etanol")

    def cancel_immediately(_stage: str, _fraction: float) -> bool:
        return True

    with pytest.raises(chemistry.JobCanceled):
        chemistry.compute(parsed.mol_block, parsed.name, JobOptions(num_conformers=1), cancel_immediately)
