from datetime import date
from typing import Annotated, Literal
from uuid import UUID
from pydantic import BaseModel, EmailStr, Field, StringConstraints, field_validator

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Password = Annotated[str, Field(min_length=16, max_length=128)]
Stage = Literal["new", "qualified", "won", "lost"]

class Login(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)

class Member(Login):
    name: Name
    password: Password
    role: Literal["admin", "staff"]

class ChangePassword(BaseModel):
    current: str = Field(max_length=128)
    password: Password

class LeadInput(BaseModel):
    name: Name
    email: EmailStr | Literal[""] = ""
    phone: str = Field(default="", max_length=35)
    source: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
    value: float = Field(default=0, ge=0, le=1e12, allow_inf_nan=False)
    stage: Stage = "new"
    expectedClose: date | None = None
    assignee: UUID | None = None
    notes: str = Field(default="", max_length=4000)

    @field_validator("expectedClose", "assignee", mode="before")
    @classmethod
    def empty_optional(cls, value):
        return None if value == "" else value

    @field_validator("phone")
    @classmethod
    def normalize_phone(cls, value):
        import re
        if not re.fullmatch(r"[+0-9().\s-]*", value):
            raise ValueError("Invalid phone number")
        digits = re.sub(r"[^0-9]", "", value)
        if digits.startswith("00"):
            digits = digits[2:]
        elif digits.startswith("03") and len(digits) == 11:
            digits = "92" + digits[1:]
        if digits and not 7 <= len(digits) <= 15:
            raise ValueError("Invalid phone number length")
        return digits

class LeadEdit(LeadInput):
    version: int = Field(ge=0)

class InboundLead(LeadInput):
    externalId: str = Field(min_length=1, max_length=140)
    modelScore: int | None = Field(default=None, ge=0, le=100)

class KnowledgeInput(BaseModel):
    title: Name
    content: str = Field(min_length=1, max_length=12000)

class DraftInput(BaseModel):
    message: str = Field(min_length=1, max_length=4000)

class SOPInput(BaseModel):
    has_email: int = Field(ge=0, le=100)
    has_phone: int = Field(ge=0, le=100)
    has_value: int = Field(ge=0, le=100)
    has_close_date: int = Field(ge=0, le=100)
    is_qualified: int = Field(ge=0, le=100)


class ConsentInput(BaseModel):
    whatsapp: bool = False
    sms: bool = False
    email: bool = False
    conversion: bool = False
    basis: str = Field(default="", max_length=300)
