import pytest

from tools.evaluate_external_selection import parse_instance, independent_optimum, evaluate


def test_external_selection_parser_and_independent_oracle():
    p = parse_instance("3 5\n4 2\n6 3\n9 5\n")
    assert independent_optimum(p) == 10
    results = evaluate({"fixture": p})
    assert len(results) == 12
    assert all(r["reward"] <= 10 for r in results)


def test_external_selection_rejects_noninteger_or_embedded_answer():
    for raw in ("1 5\n4.2 2", "1 5\n4 2\n1", "24 5\n4 2", "1 10001\n4 2"):
        with pytest.raises(ValueError):
            parse_instance(raw)
