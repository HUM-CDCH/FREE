"""Docling's table structure decoder without its repeated reading of the page: the same numbers, in about half the time.

The model writes a table's structure one tag at a time. Its own decoder projects the page image to attention keys and
values again in every layer for each new tag, although the image does not change while a table is written: here it is
projected once a table. The earlier tags are still projected together at every tag. Keeping theirs too would halve the
time again, but a projection of one tag alone rounds differently, which moves cell boxes by up to 0.0002 pt.
"""
import torch
from docling_ibm_models.tableformer.models.table04_rs.transformer_rs import TMTransformerDecoder
from torch import Tensor, nn
from torch.nn.functional import linear, scaled_dot_product_attention

type Projected = tuple[Tensor, Tensor]  # attention keys and values


def _projected(attention: nn.MultiheadAttention, image: Tensor) -> Projected:
    size = attention.embed_dim
    both = linear(image, attention.in_proj_weight[size:], attention.in_proj_bias[size:])
    return both[..., :size].contiguous(), both[..., size:].contiguous()


def _attend(attention: nn.MultiheadAttention, query: Tensor, image: Projected) -> Tensor:
    """`attention(query, image, image, need_weights=False)` in inference, `image` already projected."""
    size, heads = attention.embed_dim, attention.num_heads

    def split(part: Tensor) -> Tensor:  # (length, batch, size) to (batch, heads, length, size of a head)
        return part.view(part.shape[0], part.shape[1], heads, size // heads).permute(1, 2, 0, 3)
    asked = linear(query, attention.in_proj_weight[:size], attention.in_proj_bias[:size])
    found = scaled_dot_product_attention(split(asked), *map(split, image))
    return attention.out_proj(found.permute(2, 0, 1, 3).reshape(query.shape))


class TableDecoder(nn.Module):
    """Stands in for docling-ibm-models' `TMTransformerDecoder` in inference, over its own layers. `cache` is opaque to
    the caller, which hands back what the previous tag returned and starts each table with None; of the output it reads
    only the last tag's."""

    @classmethod
    def install(cls, model) -> None:
        """Only adapt Docling's supported TableFormer implementation. Other table backends keep their decoder."""
        predictor = getattr(model, "tf_predictor", None)
        if predictor is not None and hasattr(predictor, "get_model"):
            tags = getattr(predictor.get_model(), "_tag_transformer", None)
            decoder = getattr(tags, "_decoder", None)
            if isinstance(decoder, TMTransformerDecoder):
                tags._decoder = cls(decoder).eval()

    def __init__(self, decoder: nn.TransformerDecoder) -> None:
        super().__init__()
        self.layers = decoder.layers

    def forward(self, tgt: Tensor, memory: Tensor, cache: list[tuple[Tensor, Projected]] | None = None,
                **_masks) -> tuple[Tensor, list[tuple[Tensor, Projected]]]:  # the original ignores its masks too
        tags, kept = tgt, []  # every tag so far, as the layer before wrote it
        for index, layer in enumerate(self.layers):
            if cache is None:
                image = _projected(layer.multihead_attn, memory)
            else:
                earlier, image = cache[index]
                if index:
                    tags = torch.cat([earlier, tags])
            kept.append((tags, image))
            last = tags[-1:]
            last = layer.norm1(last + layer.self_attn(last, tags, tags, need_weights=False)[0])
            last = layer.norm2(last + _attend(layer.multihead_attn, last, image))
            tags = layer.norm3(last + layer.linear2(layer.activation(layer.linear1(last))))
        return tags, kept
