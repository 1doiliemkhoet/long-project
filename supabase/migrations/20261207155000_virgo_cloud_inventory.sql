-- Virgo cloud product inventory functions.
-- Product CRUD is protected by existing products RLS policies.
-- Checkout, cancellation, and admin status changes update stock transactionally.

CREATE OR REPLACE FUNCTION public.virgo_create_order(p_order jsonb, p_cancel_token_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_item jsonb;
  v_product_id text;
  v_qty integer;
  v_item_price bigint;
  v_expected_price bigint;
  v_product_price bigint;
  v_product_sale_price bigint;
  v_product_stock integer;
  v_product_visible boolean;
  v_product_status text;
  v_product_name text;
  v_subtotal bigint := 0;
  v_expected_discount bigint := 0;
  v_expected_shipping bigint := 0;
  v_expected_total bigint := 0;
  v_coupon text;
  v_items_count integer;
  v_order_id text;
  v_phone text;
BEGIN
  IF p_order IS NULL OR jsonb_typeof(p_order) <> 'object'
     OR jsonb_typeof(p_order->'items') <> 'array'
     OR p_cancel_token_hash IS NULL
     OR p_cancel_token_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_order';
  END IF;
  v_order_id := coalesce(p_order->>'id', '');
  v_phone := coalesce(p_order->>'phone', '');
  v_coupon := upper(coalesce(p_order->>'coupon', ''));
  IF v_order_id !~ '^VRG-[0-9]{10}$' OR length(v_phone) < 6 OR length(v_phone) > 30 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_order';
  END IF;
  v_items_count := jsonb_array_length(p_order->'items');
  IF v_items_count < 1 OR v_items_count > 30 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_items';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_order->'items')
  LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR coalesce(v_item->>'productId', '') = ''
       OR coalesce(v_item->>'name', '') = ''
       OR coalesce(v_item->>'qty', '') !~ '^[0-9]{1,2}$'
       OR coalesce(v_item->>'price', '') !~ '^[0-9]{1,10}$' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_items';
    END IF;
    v_product_id := v_item->>'productId';
    v_qty := (v_item->>'qty')::integer;
    v_item_price := (v_item->>'price')::bigint;
    IF v_qty < 1 OR v_qty > 99 THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_items';
    END IF;

    SELECT price, sale_price, stock, visible, status, name
      INTO v_product_price, v_product_sale_price, v_product_stock, v_product_visible, v_product_status, v_product_name
    FROM public.products WHERE id = v_product_id FOR UPDATE;
    IF NOT FOUND OR v_product_visible IS DISTINCT FROM true OR v_product_status <> 'in_stock' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'product_unavailable';
    END IF;
    IF v_product_stock < v_qty THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'out_of_stock';
    END IF;
    IF v_item->>'name' <> v_product_name THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'product_unavailable';
    END IF;

    v_expected_price := v_product_price;
    IF v_product_sale_price IS NOT NULL AND v_product_sale_price > 0
       AND v_product_sale_price < v_product_price THEN
      v_expected_price := v_product_sale_price;
    END IF;
    IF v_item_price <> v_expected_price THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'price_changed';
    END IF;

    v_subtotal := v_subtotal + (v_item_price * v_qty);
    IF v_subtotal > 10000000000 THEN
      RAISE EXCEPTION USING ERRCODE = '22003', MESSAGE = 'invalid_total';
    END IF;
    UPDATE public.products
    SET stock = stock - v_qty,
        status = CASE WHEN stock - v_qty > 0 THEN 'in_stock' ELSE 'out_of_stock' END,
        updated_at = clock_timestamp()
    WHERE id = v_product_id;
  END LOOP;

  IF v_coupon NOT IN ('', 'VIRGO10', 'VIP200K', 'FREESHIP') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_coupon';
  END IF;
  IF v_coupon = 'VIRGO10' AND v_subtotal > 0 THEN
    v_expected_discount := round(v_subtotal * 0.10)::bigint;
  ELSIF v_coupon = 'VIP200K' THEN
    IF v_subtotal < 1500000 THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_coupon';
    END IF;
    v_expected_discount := 200000;
  END IF;
  v_expected_shipping := CASE WHEN v_subtotal >= 1000000 OR v_subtotal = 0 THEN 0 ELSE 30000 END;
  IF v_coupon = 'FREESHIP' THEN v_expected_shipping := 0; END IF;
  v_expected_total := greatest(0, v_subtotal - v_expected_discount + v_expected_shipping);

  IF coalesce(p_order->>'discount', '') !~ '^[0-9]{1,12}$'
     OR coalesce(p_order->>'shippingFee', '') !~ '^[0-9]{1,12}$'
     OR coalesce(p_order->>'total', '') !~ '^[0-9]{1,12}$'
     OR (p_order->>'discount')::bigint <> v_expected_discount
     OR (p_order->>'shippingFee')::bigint <> v_expected_shipping
     OR (p_order->>'total')::bigint <> v_expected_total THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_total';
  END IF;

  INSERT INTO public.orders (id, phone, data, cancel_token_hash)
  VALUES (v_order_id, v_phone, p_order, p_cancel_token_hash);
  RETURN jsonb_build_object('ok', true, 'orderId', v_order_id);
END;
$function$
;
REVOKE ALL ON FUNCTION public.virgo_create_order(jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.virgo_create_order(jsonb, text) TO service_role;

CREATE OR REPLACE FUNCTION public.virgo_cancel_order(p_order_id text, p_phone text, p_cancel_token_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_order public.orders%rowtype;
  v_data jsonb;
  v_item jsonb;
  v_created_at_ms bigint;
  v_now_ms bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_qty integer;
  v_product_id text;
BEGIN
  IF p_order_id IS NULL OR p_order_id !~ '^VRG-[0-9]{6,10}$'
     OR p_phone IS NULL OR length(p_phone) > 30
     OR p_cancel_token_hash IS NULL OR p_cancel_token_hash !~ '^[a-f0-9]{64}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;
  IF regexp_replace(coalesce(v_order.phone, ''), '[^0-9]', '', 'g')
       <> regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g')
     OR v_order.cancel_token_hash IS NULL
     OR v_order.cancel_token_hash <> p_cancel_token_hash THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;

  v_data := v_order.data;
  IF coalesce(v_data->>'createdAt', '') !~ '^[0-9]{10,16}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'expired');
  END IF;
  v_created_at_ms := (v_data->>'createdAt')::bigint;
  IF v_now_ms - v_created_at_ms > 1800000 OR v_created_at_ms > v_now_ms + 300000 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'expired');
  END IF;
  IF coalesce(v_data->>'status', '') NOT IN ('Chờ xác nhận', 'Đã xác nhận') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'status_not_cancellable');
  END IF;

  v_data := jsonb_set(v_data, '{status}', to_jsonb('Đã hủy'::text), true);
  v_data := jsonb_set(v_data, '{cancelledBy}', to_jsonb('Khách hàng'::text), true);
  v_data := jsonb_set(v_data, '{cancelledAt}', to_jsonb(v_now_ms), true);

  IF jsonb_typeof(v_data->'items') = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(v_data->'items')
    LOOP
      IF coalesce(v_item->>'productId', '') <> ''
         AND coalesce(v_item->>'qty', '') ~ '^[0-9]{1,2}$' THEN
        v_product_id := v_item->>'productId';
        v_qty := (v_item->>'qty')::integer;
        IF v_qty BETWEEN 1 AND 99 THEN
          UPDATE public.products
          SET stock = stock + v_qty,
              status = CASE WHEN stock + v_qty > 0 THEN 'in_stock' ELSE 'out_of_stock' END,
              updated_at = clock_timestamp()
          WHERE id = v_product_id;
        END IF;
      END IF;
    END LOOP;
  END IF;

  UPDATE public.orders SET data = v_data, updated_at = clock_timestamp() WHERE id = p_order_id;
  RETURN jsonb_build_object(
    'ok', true,
    'order', jsonb_build_object(
      'id', p_order_id, 'status', 'Đã hủy',
      'cancelledBy', 'Khách hàng', 'cancelledAt', v_now_ms
    )
  );
END;
$function$
;
REVOKE ALL ON FUNCTION public.virgo_cancel_order(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.virgo_cancel_order(text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.virgo_admin_update_order_status(p_order_id text, p_new_status text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_order public.orders%rowtype;
  v_data jsonb;
  v_item jsonb;
  v_previous_status text;
  v_qty integer;
  v_product_id text;
  v_now_ms bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.virgo_admin_users WHERE user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'admin_required';
  END IF;

  IF p_new_status NOT IN (
    'Chờ xác nhận', 'Đã xác nhận', 'Đang chuẩn bị hàng',
    'Đang giao hàng', 'Đã giao thành công', 'Đã hủy'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_status';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'order_not_found';
  END IF;

  v_data := v_order.data;
  v_previous_status := coalesce(v_data->>'status', '');
  IF v_previous_status = p_new_status THEN
    RETURN jsonb_build_object('ok', true, 'unchanged', true);
  END IF;

  IF jsonb_typeof(v_data->'items') = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(v_data->'items')
    LOOP
      IF coalesce(v_item->>'productId', '') <> ''
         AND coalesce(v_item->>'qty', '') ~ '^[0-9]{1,2}$' THEN
        v_product_id := v_item->>'productId';
        v_qty := (v_item->>'qty')::integer;
        IF v_qty BETWEEN 1 AND 99 THEN
          IF v_previous_status <> 'Đã hủy' AND p_new_status = 'Đã hủy' THEN
            UPDATE public.products
            SET stock = stock + v_qty,
                status = CASE WHEN stock + v_qty > 0 THEN 'in_stock' ELSE 'out_of_stock' END,
                updated_at = clock_timestamp()
            WHERE id = v_product_id;
          ELSIF v_previous_status = 'Đã hủy' AND p_new_status <> 'Đã hủy' THEN
            UPDATE public.products
            SET stock = stock - v_qty,
                status = CASE WHEN stock - v_qty > 0 THEN 'in_stock' ELSE 'out_of_stock' END,
                updated_at = clock_timestamp()
            WHERE id = v_product_id AND stock >= v_qty;
            IF NOT FOUND THEN
              RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'insufficient_stock';
            END IF;
          END IF;
        END IF;
      END IF;
    END LOOP;
  END IF;

  v_data := jsonb_set(v_data, '{status}', to_jsonb(p_new_status), true);
  IF p_new_status = 'Đã hủy' THEN
    v_data := jsonb_set(v_data, '{cancelledBy}', to_jsonb('Quản trị viên'::text), true);
    v_data := jsonb_set(v_data, '{cancelledAt}', to_jsonb(v_now_ms), true);
  ELSE
    v_data := jsonb_set(v_data, '{cancelledBy}', 'null'::jsonb, true);
    v_data := jsonb_set(v_data, '{cancelledAt}', 'null'::jsonb, true);
  END IF;

  UPDATE public.orders SET data = v_data, updated_at = clock_timestamp() WHERE id = p_order_id;
  RETURN jsonb_build_object('ok', true, 'orderId', p_order_id, 'status', p_new_status);
END;
$function$
;
REVOKE ALL ON FUNCTION public.virgo_admin_update_order_status(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.virgo_admin_update_order_status(text, text) TO authenticated;
