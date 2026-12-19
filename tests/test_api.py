import json

from rdkit import Chem


def _sdf_block(smiles: str, name: str) -> str:
    mol = Chem.MolFromSmiles(smiles)
    mol.SetProp("_Name", name)
    return Chem.MolToMolBlock(mol)


def _create(client, smiles="CCO", **options):
    response = client.post(
        "/api/jobs",
        json={"smiles": smiles, "options": {"num_conformers": 1, "max_iters": 100, **options}},
    )
    return response


def test_health_reports_rdkit_and_queue(client):
    body = client.get("/api/health").json()
    assert body["status"] == "ok"
    assert body["rdkit_version"]
    assert body["queue"]["total"] == 0
    assert body["limits"]["max_heavy_atoms"] > 0


def test_create_process_and_fetch_job(client, process_job):
    response = _create(client, "CC(=O)Oc1ccccc1C(=O)O", num_conformers=2)
    assert response.status_code == 201
    created = response.json()["created"][0]
    assert created["status"] == "queued"
    assert created["formula"] == "C9H8O4"

    job = process_job()
    assert job["id"] == created["id"]

    detail = client.get(f"/api/jobs/{created['id']}").json()
    assert detail["status"] == "succeeded"
    assert detail["result"]["properties"]["formula"] == "C9H8O4"
    assert detail["result"]["conformers"]
    assert detail["energy_min"] == detail["result"]["energies"]["min"]
    assert detail["force_field"] == "MMFF94"
    assert detail["conformers"] == len(detail["result"]["conformers"])

    listing = client.get("/api/jobs").json()
    assert listing["counts"]["succeeded"] == 1
    assert listing["jobs"][0]["id"] == created["id"]
    assert "result" not in listing["jobs"][0]

    health = client.get("/api/health").json()
    assert health["worker"]["alive"] is True


def test_invalid_smiles_is_rejected_with_reason(client):
    response = _create(client, "C1CC")
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["created"] == []
    assert detail["rejected"][0]["error"]
    assert "SMILES" in detail["rejected"][0]["error"]


def test_mixed_batch_creates_valid_entries_only(client):
    response = _create(client, "CCO\nC1CC\nc1ccccc1 benzene")
    assert response.status_code == 201
    body = response.json()
    assert len(body["created"]) == 2
    assert len(body["rejected"]) == 1
    names = {job["name"] for job in body["created"]}
    assert names == {"C2H6O", "benzene"}


def test_batch_limit_is_enforced(client):
    response = _create(client, "\n".join(["C"] * 51))
    assert response.status_code == 422
    assert "Maksimal" in response.json()["detail"]["message"]


def test_heavy_atom_limit_is_enforced(client):
    response = _create(client, "C" * 201)
    assert response.status_code == 422
    assert "atom berat" in response.json()["detail"]["rejected"][0]["error"]


def test_sdf_upload_creates_one_job_per_record(client, process_job):
    sdf = (
        _sdf_block("CCO", "Etanol")
        + "$$$$\n"
        + _sdf_block("c1ccccc1", "Benzena")
        + "$$$$\n"
    )
    response = client.post(
        "/api/jobs/upload",
        files={"file": ("molekul.sdf", sdf, "chemical/x-mdl-sdfile")},
        data={"options": json.dumps({"num_conformers": 1, "max_iters": 100})},
    )
    assert response.status_code == 201
    created = response.json()["created"]
    assert [job["name"] for job in created] == ["Etanol", "Benzena"]
    assert created[0]["input_type"] == "sdf"

    process_job()
    process_job()
    detail = client.get(f"/api/jobs/{created[0]['id']}").json()
    assert detail["status"] == "succeeded"
    assert detail["result"]["properties"]["formula"] == "C2H6O"


def test_upload_rejects_bad_options(client):
    response = client.post(
        "/api/jobs/upload",
        files={"file": ("molekul.smi", "CCO\n", "text/plain")},
        data={"options": "{bukan json"},
    )
    assert response.status_code == 422


def test_upload_rejects_empty_file(client):
    response = client.post(
        "/api/jobs/upload",
        files={"file": ("molekul.smi", "   ", "text/plain")},
        data={"options": "{}"},
    )
    assert response.status_code == 422


def test_cancel_retry_and_delete_flow(client, process_job):
    created = _create(client).json()["created"][0]

    canceled = client.post(f"/api/jobs/{created['id']}/cancel")
    assert canceled.status_code == 200
    assert canceled.json()["status"] == "canceled"

    assert client.post(f"/api/jobs/{created['id']}/cancel").status_code == 409

    retried = client.post(f"/api/jobs/{created['id']}/retry")
    assert retried.status_code == 200
    assert retried.json()["status"] == "queued"

    process_job()
    detail = client.get(f"/api/jobs/{created['id']}").json()
    assert detail["status"] == "succeeded"

    assert client.delete(f"/api/jobs/{created['id']}").status_code == 200
    assert client.get(f"/api/jobs/{created['id']}").status_code == 404


def test_sdf_download_contains_conformers_and_energy(client, process_job):
    created = _create(client, "CCO", num_conformers=2).json()["created"][0]
    process_job()

    response = client.get(f"/api/jobs/{created['id']}/sdf")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("chemical/x-mdl-sdfile")
    text = response.text
    assert "$$$$" in text
    assert "ENERGY_KCAL_MOL" in text
    assert "CONFORMER_INDEX" in text


def test_sdf_download_requires_result(client):
    created = _create(client).json()["created"][0]
    assert client.get(f"/api/jobs/{created['id']}/sdf").status_code == 409


def test_status_filter_and_unknown_status(client):
    _create(client)
    assert client.get("/api/jobs?status=queued").json()["counts"]["queued"] == 1
    assert client.get("/api/jobs?status=selesai").status_code == 422


def test_missing_job_returns_404(client):
    assert client.get("/api/jobs/tidak-ada").status_code == 404
    assert client.post("/api/jobs/tidak-ada/cancel").status_code == 404
    assert client.delete("/api/jobs/tidak-ada").status_code == 404


def test_examples_endpoint(client):
    examples = client.get("/api/examples").json()["examples"]
    assert len(examples) >= 4
    assert all("smiles" in example and "name" in example for example in examples)
