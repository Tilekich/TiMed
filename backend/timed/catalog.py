from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from timed.ingest.projection import parse_gtin

router = APIRouter(prefix="/v1/catalog", tags=["catalog"])
Market = Annotated[str, Query(pattern=r"^[A-Z]{2}$")]
PageSize = Annotated[int, Query(ge=1, le=50)]
_NO_STORE = {"Cache-Control": "no-store"}
_LENGTH_BY_SYMBOLOGY = {"ean8": 8, "upca": 12, "ean13": 13, "gtin14": 14, "gs1": 14}

_LOOKUP = text("SELECT catalog_api.lookup(:market, :gtin)")
_SEARCH = text("SELECT * FROM catalog_api.search(:market, :by, :q, :after, :cap)")
_PRODUCT = text("SELECT catalog_api.product_card(:market, :id, :after, :cap)")
_PACKAGE = text("SELECT catalog_api.package_card(:market, :id)")


class CatalogHit(BaseModel):
    id: UUID
    name: str
    kind: str | None


class SearchPage(BaseModel):
    items: list[CatalogHit]
    next_after: UUID | None = None


class BarcodeResult(BaseModel):
    status: Literal["found", "unknown", "unresolved"]
    reason: Literal["ambiguous", "conflict", "review_required"] | None = None
    product_id: UUID | None = None
    package_id: UUID | None = None


class PackageHit(BaseModel):
    id: UUID
    presentation: str | None
    manual_only: bool


class ProductCard(CatalogHit):
    form: str | None
    substances: list[str]
    packages: list[PackageHit]
    next_after: UUID | None = None


class PackageCard(PackageHit):
    product_id: UUID
    name: str
    size_value: str | None
    size_unit: str | None
    dosage_text: str | None
    manufacturers: list[str]


def _read(request: Request, statement, parameters: dict, *, rows: bool = False):
    database = request.app.state.catalog_database
    if database is None:
        raise HTTPException(503, "Catalog unavailable", headers=_NO_STORE)
    try:
        with database.transaction() as session:
            result = session.execute(statement, parameters)
            if rows:
                return result.mappings().all()
            return result.scalar_one()
    except SQLAlchemyError:
        raise HTTPException(503, "Catalog unavailable", headers=_NO_STORE) from None


@router.get("/lookup", response_model_exclude_none=True)
def lookup(
    request: Request, response: Response, market: Market,
    code: Annotated[str, Query(min_length=1, max_length=64)],
    symbology: Literal["gtin", "gtin14", "ean13", "ean8", "upca", "gs1"] = "gtin",
) -> BarcodeResult:
    digits, gtin, issue = parse_gtin(code, allow_ean8=symbology == "ean8")
    expected = _LENGTH_BY_SYMBOLOGY.get(symbology)
    if issue or (expected is not None and len(digits) != expected):
        raise HTTPException(422, "Invalid GTIN for the specified symbology", headers=_NO_STORE)
    response.headers.update(_NO_STORE)
    return BarcodeResult.model_validate(_read(request, _LOOKUP, {"market": market, "gtin": gtin}))


@router.get("/search")
def search(
    request: Request, response: Response, market: Market,
    q: Annotated[str, Query(min_length=2, max_length=100)], by: Literal["name", "substance"] = "name",
    limit: PageSize = 20, after: UUID | None = None,
) -> SearchPage:
    q = q.strip()
    if len(q) < 2 or not q.isprintable():
        raise HTTPException(422, "Use a printable search prefix of at least two characters", headers=_NO_STORE)
    response.headers.update(_NO_STORE)
    found = _read(request, _SEARCH, {
        "market": market, "by": by, "q": q, "after": after, "cap": limit + 1,
    }, rows=True)
    return SearchPage(
        items=[CatalogHit.model_validate(hit) for hit in found[:limit]],
        next_after=found[limit - 1]["id"] if len(found) > limit else None,
    )


@router.get("/products/{product_id}")
def product(
    request: Request, response: Response, product_id: UUID, market: Market,
    limit: PageSize = 20, after: UUID | None = None,
) -> ProductCard:
    result = _read(request, _PRODUCT, {
        "market": market, "id": product_id, "after": after, "cap": limit + 1,
    })
    if result is None:
        raise HTTPException(404, "Catalog item not found", headers=_NO_STORE)
    response.headers.update(_NO_STORE)
    if len(result["packages"]) > limit:
        result["packages"] = result["packages"][:limit]
        result["next_after"] = result["packages"][-1]["id"]
    return ProductCard.model_validate(result)


@router.get("/packages/{package_id}")
def package(request: Request, response: Response, package_id: UUID, market: Market) -> PackageCard:
    result = _read(request, _PACKAGE, {"market": market, "id": package_id})
    if result is None:
        raise HTTPException(404, "Catalog item not found", headers=_NO_STORE)
    response.headers.update(_NO_STORE)
    return PackageCard.model_validate(result)
