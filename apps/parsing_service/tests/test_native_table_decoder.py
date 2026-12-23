"""The table decoder that keeps the projected page writes exactly what docling-ibm-models' own decoder writes."""
from types import SimpleNamespace

import pytest
import torch
from docling_ibm_models.tableformer.models.table04_rs.transformer_rs import (
    TMTransformerDecoder,
    TMTransformerDecoderLayer,
)

from kei_exp.transcription import table_decoder
from kei_exp.transcription.table_decoder import TableDecoder

SIZE, IMAGE = 32, 49


@pytest.fixture
def decoders():
    torch.manual_seed(7)
    original = TMTransformerDecoder(TMTransformerDecoderLayer(SIZE, 4, 64), 3).eval()
    return original, TableDecoder(original).eval()


def test_install_only_replaces_the_supported_decoder_once(decoders):
    tags = SimpleNamespace(_decoder=decoders[0])
    model = SimpleNamespace(tf_predictor=SimpleNamespace(get_model=lambda: SimpleNamespace(_tag_transformer=tags)))
    TableDecoder.install(model)
    adapted = tags._decoder
    assert isinstance(adapted, TableDecoder) and not adapted.training
    TableDecoder.install(model)
    assert tags._decoder is adapted
    tags._decoder = other = object()
    TableDecoder.install(model)
    assert tags._decoder is other


def written(decoder, image, tags):
    """The decoder's last output after each tag, called as `TableModel04_rs.predict` calls it."""
    cache, outputs = None, []
    with torch.inference_mode():
        for count in range(1, len(tags) + 1):
            decoded, cache = decoder(tags[:count], image, cache, memory_key_padding_mask=None)
            outputs.append(decoded[-1, :, :])
    return torch.stack(outputs)


def test_every_tag_decodes_to_the_original_numbers_and_a_new_table_starts_afresh(decoders):
    original, reusing = decoders
    for length in (40, 1, 25):  # another image and other tags: nothing of the previous table is left
        image, tags = torch.randn(IMAGE, 1, SIZE), torch.randn(length, 1, SIZE)
        assert torch.equal(written(reusing, image, tags), written(original, image, tags))


def test_the_page_image_is_projected_once_a_table_in_each_layer(decoders, monkeypatch):
    _, reusing = decoders
    projected, images = table_decoder._projected, []
    monkeypatch.setattr(table_decoder, "_projected",
                        lambda attention, image: images.append(image) or projected(attention, image))
    first, second = torch.randn(IMAGE, 1, SIZE), torch.randn(IMAGE, 1, SIZE)
    written(reusing, first, torch.randn(10, 1, SIZE))
    written(reusing, second, torch.randn(5, 1, SIZE))
    assert [image is first for image in images] == [True] * 3 + [False] * 3
