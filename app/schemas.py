"""Request models and shared option defaults."""

from typing import Literal

from pydantic import BaseModel, Field, field_validator


class JobOptions(BaseModel):
    num_conformers: int = Field(10, ge=1, le=50)
    force_field: Literal["auto", "mmff94", "mmff94s", "uff"] = "auto"
    max_iters: int = Field(500, ge=10, le=5000)
    seed: int = Field(42, ge=0, le=2_147_483_647)
    prune_rms: float = Field(0.1, ge=0.0, le=2.0)
    optimize: bool = True
    keep_largest_fragment: bool = True


class SmilesJobRequest(BaseModel):
    smiles: str | list[str]
    name: str | None = None
    options: JobOptions = Field(default_factory=JobOptions)

    @field_validator("name")
    @classmethod
    def _trim_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = value.strip()
        return value[:120] or None
