"""Doubtful Catalog scalars stay reviewable without becoming verified Evidence."""
from copy import deepcopy

import pytest

from kei_exp.kie.extract.retained import publish_final
from tests.test_durable_extraction import MemoryLease
from tests.test_unified_catalog import Model, candidate, evidence, extract

SCHEMA = {"recordDescription": "A numbered entry", "schemaNodes": [
    {"id": "ref", "name": "reference", "type": "string"}]}


def inherited(reply):
    """A reference printed in the heading above its record, so its value is read again independently."""
    source = evidence('Kreis Reference: 42\n1. Adorf.')
    model = Model(source, entry=lambda *_: {'reference': candidate('42', 'Kreis Reference: 42')})

    def answer(system, user, schema):
        return reply if system.startswith('Read the source independently') else model(system, user, schema)
    result, _ = extract(source, answer, schema=SCHEMA)
    return result


def retained(result, tree=SCHEMA):
    lease = MemoryLease(tree)
    lease.state["recordScopes"] = {str(i): [{"segment": "p1_s0", "start": i, "end": i + 1}]
                                   for i in range(len(result["records"]))}
    before = deepcopy(result)
    publish_final(lease, result)
    assert result == before
    snapshot, = lease.publications.values()
    assert snapshot["coverage"]["finalizedAttempt"]["attemptId"] == lease.attempt
    return snapshot["values"]


@pytest.mark.parametrize('reply', [None, 'An invented value'])
def test_an_inherited_scalar_whose_independent_reading_disagrees_is_rejected(reply):
    """Not Pro's doubtful verdict, kept for review: a reading that answers otherwise refuses the inherited value."""
    result = inherited({'C1': reply})
    assert result['records'][0]['reference'] is None and not result['proposed']
    assert [(row['value'], row['reason']) for row in result['rejected']] == [('42', 'verification_rejected')]
    value, = retained(result)
    assert (value['modelValue'], value['grounding'], value['evidence']) == (None, 'ungrounded', [])
    assert result['completeness']['processing']


def test_an_accepted_value_and_its_evidence_take_priority_over_proposals():
    result = inherited({'C1': '42'})
    result['proposed'].append({'path': ['records', 0, 'reference'], 'value': 'wrong'})
    value, = retained(result)
    assert value['modelValue'] == '42' and value['grounding'] == 'grounded' and value['evidence']


@pytest.mark.parametrize(('proposals', 'expected'), [(['42', '42'], '42'), (['42', '43'], None), ([42], None)])
def test_only_one_distinct_typed_proposal_can_fill_an_absent_scalar(proposals, expected):
    result = {'strategy': 'catalog', 'options': {'unified': {'defaults': 12}}, 'records': [{'reference': None}],
              'proposed': [{'path': ['records', 0, 'reference'], 'value': value} for value in proposals]}
    value, = retained(result)
    assert value['modelValue'] == expected and value['grounding'] == 'ungrounded' and not value['evidence']


def test_proposals_follow_object_fields_without_inventing_list_identity():
    tree = {'recordDescription': 'An entry', 'schemaNodes': [
        {'id': 'group', 'name': 'details', 'type': 'object', 'children': SCHEMA['schemaNodes']},
        {'id': 'items', 'name': 'items', 'type': 'array', 'children': SCHEMA['schemaNodes']}]}
    result = {'strategy': 'catalog', 'options': {'unified': {'defaults': 12}},
              'records': [{'details': None, 'items': [{'reference': None}]}], 'proposed': [
                  {'path': ['records', 0, 'details', 'reference'], 'value': '42'},
                  {'path': ['records', 0, 'items', 0, 'reference'], 'value': '43'},
                  {'path': ['records', 0, 'items', None, 'reference'], 'value': '44'},
                  {'path': ['records', 1, 'details', 'reference'], 'value': 'another record'}]}
    values = {value['fieldId']: value for value in retained(result, tree)}
    assert values['group']['modelValue'] == {'reference': '42'}
    assert values['group']['grounding'] == 'ungrounded' and not values['group']['evidence']
    assert values['items']['modelValue'] == [{'reference': None}]


def test_final_identity_changes_with_values_or_diagnostics_even_with_the_same_proof():
    lease = MemoryLease(SCHEMA)
    lease.state["recordScopes"] = {"0": [{"segment": "p1_s0", "start": 0, "end": 1}]}
    result = {"strategy": "catalog", "records": [{"reference": "42"}], "seconds": 2}
    publish_final(lease, result)
    revised = {**result, "records": [{"reference": "43"}]}
    publish_final(lease, revised)
    publish_final(lease, {**revised, "seconds": 3})
    first, second, third = lease.publications.values()
    assert first["coverage"] == second["coverage"]
    assert [first["values"][0]["modelValue"], second["values"][0]["modelValue"]] == ["42", "43"]
    assert second["values"] == third["values"]
    assert third["coverage"] == {**second["coverage"], "diagnostics": {"strategy": "catalog", "seconds": 3}}


@pytest.mark.parametrize('reply', [{}, {'C1': {}}, {'C1': candidate('42', 'Kreis Reference: 42')}],
                         ids=['missing-label', 'empty-reading', 'retired-quoted-shape'])
def test_a_reading_that_is_not_the_value_alone_is_neither_agreement_nor_an_explicit_null(reply):
    result = inherited(reply)
    assert [(proposal['value'], proposal['reason']) for proposal in result['proposed']] == [('42', 'verification_unresolved')]
    value, = retained(result)
    assert value['modelValue'] == '42' and value['grounding'] == 'ungrounded' and not value['evidence']
